import createRace from './race.mjs'
import {MountainGPU,adapterForGame,fullScreen} from './gpu.mjs'
const imageMap={
  biome:[21,4096,4096],regional:[22,2545,3110,8],regional_relief:[23,4200,4352,8],
  tributaries:[27,3072,6144],alluvial:[28,4200,4352],butte:[34,6144,3584],
  patina:[35,6144,3584],rubber:[32,1152,12288],dome0:[18,4096,1088],dome1:[19,4096,1088]
}
export async function file(path,options={}){
  const r=await fetch(new URL(path,import.meta.url),options)
  if(!r.ok)throw Error('파일을 읽지 못했어요. '+path+' ('+r.status+')')
  return r
}
// Keep only validated, content-addressed pieces. On HTTPS a visitor
// can resume the download, even if the CDN uses a short HTTP lifetime.
async function openCache(){
  if(!globalThis.caches||location.protocol!=='https:'&&!new URLSearchParams(location.search).has('cache'))return null
  try{return await caches.open('ridgeline.packs.'+new URL('.',import.meta.url).pathname)}catch{return null}
}
async function bytes(part,gz,cache,stats){
  const [id,n,ready]=part
  let err
  for(let j=0;j<3;j++){
    try{
      const path='data/'+id+'.rgl'
      const key=new URL(path,import.meta.url).href
      const saved=cache&&j===0?await cache.match(key).catch(()=>null):null
      const r=saved||await file(path,{cache:cache||j?'no-store':'default',signal:AbortSignal.timeout(90000)})
      let b=await r.arrayBuffer()
      if(b.byteLength!==n)throw Error('받은 자료의 크기가 맞지 않아요. '+id)
      const sha=new Uint8Array(await crypto.subtle.digest('SHA-256',b))
      const hex=Array.from(sha.slice(0,10),v=>v.toString(16).padStart(2,'0')).join('')
      if(hex!==id)throw Error('자료 확인 실패 '+id)
      if(saved)stats.hits+=n
      else if(cache){
         // The cache is optional, e.g. it may be full or disabled by the user.
         const copy=new Response(b,{headers:{'Content-Type':'application/octet-stream'}})
         await cache.put(key,copy).catch(()=>{})
      }
      if(gz)b=await new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()
      if(b.byteLength!==ready)throw Error('압축을 풀 수 없어요. '+id)
      return new Uint8Array(b)
    }catch(e){err=e;await new Promise(resolve=>setTimeout(resolve,180*(j+1)))}
  }
  throw err
}
class MaterialAtlas{
  constructor(g,size){
    const d=g.d
    this.g=g;this.size=size
    this.a=g.slots[16]=g.texture(size,size,1,true,g.compact?45:34,'scan diffuse + AO')
    this.n=g.slots[17]=g.texture(size,size,1,true,34,'scan normal + roughness + mask')
    // A single pass packs the 3 or 4 original images into the two
    // texture-array layers used by the native shading functions.
    const mod=d.createShaderModule({label:'scan packing',code:fullScreen+
      '@group(0) @binding(0) var base:texture_2d<f32>;'+
      '@group(0) @binding(1) var norm:texture_2d<f32>;'+
      '@group(0) @binding(2) var arm:texture_2d<f32>;'+
      '@group(0) @binding(3) var mask:texture_2d<f32>;'+
      '@group(0) @binding(4) var s:sampler;'+
      'struct PBR { @location(0) albedo:vec4f, @location(1) detail:vec4f }'+
      '@fragment fn material(v:Point)->PBR{'+
      ' let c=textureSampleLevel(base,s,v.uv,0.);let n=textureSampleLevel(norm,s,v.uv,0.);'+
      ' let b=textureSampleLevel(arm,s,v.uv,0.);let a=textureSampleLevel(mask,s,v.uv,0.).x;'+
      // Native WIC's scaling path uses BGRA, unlike its direct 2048px decode.
      ' let wicSize=vec2u(2048u);'+
      ' let al=select(c.bgr,c.rgb,all(textureDimensions(base)==wicSize));'+
      ' let nm=select(n.zy,n.xy,all(textureDimensions(norm)==wicSize));'+
      ' let channels=select(b.bgr,b.rgb,all(textureDimensions(arm)==wicSize));'+
      ' return PBR(vec4f(al,channels.r),vec4f(nm,channels.g,select(a,channels.b,textureDimensions(mask).x==1u)));}'})
    this.pipe=d.createRenderPipeline({layout:'auto',label:'material atlas',vertex:{module:mod,entryPoint:'quad'},
      fragment:{module:mod,entryPoint:'material',targets:[{format:'rgba8unorm'},{format:'rgba8unorm'}]}})
    this.layout=this.pipe.getBindGroupLayout(0)
    this.blank=d.createTexture({size:[1,1],format:'rgba8unorm',usage:TU_BIND})
  }
  async add(layer,data){
    const g=this.g,d=g.d,q=g.q
    const sizes=new Uint32Array(data.buffer,0,4)
    let head=16
    const images=await Promise.all(Array.from(sizes,size=>{
      if(!size)return null
      const b=new Blob([data.subarray(head,head+size)])
      head+=size
      return createImageBitmap(b,{premultiplyAlpha:'none',colorSpaceConversion:'none'})
    }))
    if(head!==data.length)throw Error('소재 묶음이 손상됐어요.')
    const inputs=images.map(b=>{
      if(!b)return this.blank
      const size=[b.width,b.height]
      const t=d.createTexture({size,format:'rgba8unorm',usage:TU_BIND|GPUTextureUsage.RENDER_ATTACHMENT})
      q.copyExternalImageToTexture({source:b},{texture:t},size)
      b.close()
      return t
    })
    const group=d.createBindGroup({layout:this.layout,entries:[
       ...inputs.map((x,i)=>({binding:i,resource:x.createView()})),{binding:4,resource:g.samplers[1]}]})
    const colorAttachments=[this.a,this.n].map(id=>({view:g.object(id).tex.createView({dimension:'2d',baseArrayLayer:layer,arrayLayerCount:1,mipLevelCount:1}),loadOp:'clear',storeOp:'store'}))
    const pass=g.encoder().beginRenderPass({label:'scan '+layer,colorAttachments})
    pass.setPipeline(this.pipe);pass.setBindGroup(0,group);pass.draw(3);pass.end()
    g.chain(this.a,layer);g.chain(this.n,layer);g.submit()
    for(const x of inputs)if(x!==this.blank)x.destroy()
    if(layer%4===0)await q.onSubmittedWorkDone()
  }
}
const TU_BIND=GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST
const freeFrame=()=>new Promise(resolve=>setTimeout(resolve,0))
export async function enter(canvas,callbacks,opts={}){
  const {report,progress}=callbacks
  const {a,device,compact}=await adapterForGame(opts.materialSize===1024)
  const compat=compact?await import('./compact.mjs'):null
  const watchdog=e=>report(e instanceof Error?e:Error(String(e)))
  device.onuncapturederror=e=>watchdog(e.error.message)
  device.lost.then(x=>{if(x.reason!=='destroyed')watchdog('GPU 연결이 끊겼어요. '+x.message)})
  const g=new MountainGPU(canvas,device,s=>callbacks.stage?.(s),watchdog)
  const start=performance.now()
  let [mod,pack,shader]=await Promise.all([
    (opts.factory??createRace)({host:g,printErr:msg=>console.warn(msg),onAbort:s=>watchdog('Wasm '+s)}),
    file('pack.json').then(r=>r.json()),file('shaders.json').then(r=>r.json())
  ])
  g.attach(mod)
  compat?.compactPrograms(shader)
  await g.compile(shader)
  const atlas=new MaterialAtlas(g,compact?1024:opts.materialSize??2048)
  const cache=await openCache(),stats={hits:0}
  let loaded=0
  progress(loaded,pack.total,'core')
  const queue=pack.items.slice().sort((a,b)=>priority(a)-priority(b))
  function priority(i){return {core:1,atlas:2,scan:3,audio:4}[i.kind]}
  const round=(1<<23)
  const inPtr=mod._malloc(round),outPtr=mod._malloc(round)
  if(!inPtr||!outPtr)throw Error('브라우저 메모리가 부족해요.')
  async function ingest(record){
    const {id,kind,size,delta,gz,parts}=record
    const onCPU=kind==='core'||kind==='audio'
    const onGPU=imageMap[id]
    const ptr=onCPU?mod.ccall('asset','number',['string','number'],[id,size])>>>0:0
    if(onCPU&&!ptr)throw Error('이 브라우저의 메모리가 부족해요. 다른 탭을 닫고 다시 시도해 주세요.')
    const blob=ptr?null:new Uint8Array(size)
    let cursor=0
    for(const part of parts){
      const buf=await bytes(part,gz,cache,stats)
      if(delta){
         mod.HEAPU8.set(buf,inPtr)
         mod._expand(ptr?ptr+cursor:outPtr,inPtr,buf.byteLength,delta)
         if(!ptr)blob.set(mod.HEAPU8.subarray(outPtr,outPtr+buf.byteLength),cursor)
      }else if(ptr)mod.HEAPU8.set(buf,ptr+cursor)
      else blob.set(buf,cursor)
      cursor+=buf.byteLength;loaded+=part[1]
      progress(loaded,pack.total,kind,stats.hits)
    }
    if(cursor!==size)throw Error('잘못된 패키지 크기 '+id)
    if(onGPU){
      const [slot,w,h,skip=0]=onGPU
      if(w*h*4+skip!==size)throw Error('표면 크기 '+id)
      const mip=slot!==18&&slot!==19
      const hh=h>g.maxSide?h/2:h
      const tex=g.slots[slot]=g.texture(w,hh,7,mip,1,id) // native raw maps use DXGI BGRA8
      let pixels=ptr?mod.HEAPU8.subarray(ptr+skip,ptr+size):blob.subarray(skip)
      if(hh!==h){
         const shrink=new Uint8Array(w*hh*4),row=w*4
         for(let j=0;j<hh;j++){
           const k=2*j*row
           for(let i=0;i<row;i++)shrink[j*row+i]=(pixels[k+i]+pixels[k+row+i]+1)>>1
         }
         pixels=shrink
      }
      g.q.writeTexture({texture:g.object(tex).tex},pixels,{bytesPerRow:w*4},[w,hh])
      if(mip)g.chain(tex)
      g.submit()
      await g.q.onSubmittedWorkDone()
    }
    if(kind==='scan')await atlas.add(Number(id.slice(4)),blob)
  }
  await Promise.all(Array.from({length:3},async()=>{while(queue.length)await ingest(queue.shift())}))
  atlas.blank.destroy()
  mod._free(inPtr);mod._free(outPtr)
  await g.q.onSubmittedWorkDone()
  progress(loaded,pack.total,'ready',stats.hits)
  callbacks.stage?.(0)
  await freeFrame()
  if(opts.records)mod.HEAPF32.set(opts.records,mod._recordData()>>>2)
  const quality=opts.ss??(opts.adaptive&&!compact&&canvas.height<=1080&&/blackwell|ada-lovelace/.test(a.info?.architecture||'')?2:1)
  if(!mod._startGame(canvas.width,canvas.height,quality,opts.line??9,opts.level??0,opts.view??0,opts.weather??0,+!!opts.silent)){
    throw Error(mod.UTF8ToString(mod._why()))
  }
  await g.q.onSubmittedWorkDone()
  if(compat){compat.packMaps(g,atlas.a);await g.q.onSubmittedWorkDone()}
  const status=()=>{
    const p=mod._status()>>>2
    return mod.HEAPF32.slice(p,p+49)
  }
  function frame(delta,fps=0){
    g.draws=0;g.tris=0
    if(!mod._tick(delta,fps))throw Error(mod.UTF8ToString(mod._why()))
    return status()
  }
  return {g,mod,device,frame,status,cachedBytes:stats.hits,adapter:a.info?.architecture,loadMs:performance.now()-start}
}
