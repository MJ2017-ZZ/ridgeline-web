// WebGPU implementation of the native renderer's draw commands.
// Render passes are ended before sampling a target. Each uniform update
// and each write-discard gets its own storage until queue.submit().
const touchHints=new Map([
 ['W를 눌러 출발','가속을 길게 눌러 출발'],
 ['A D  조향       S  제동       Space  도약','왼쪽에서 조향   /   오른쪽에서 도약'],
 ['P   포토 모드      F1   조작법','화면 위 Ⅱ로 일시정지'],
 ['Enter  직접 조작      G  슬로 모션      Backspace  나가기','직접 조작을 누르면 주행을 이어받아'],
 ['W  가속      A D  조향      Space  도약      J  백플립','가속을 누르고 점프 직전 도약을 눌러 봐'],
 ['↑  ↓   이동       Enter   결정      F1   조작법','원하는 메뉴를 눌러 줘'],
 ['←  →   라인 변경       ↑  ↓   메뉴       F11   전체 화면       M   소리','라인 양옆 화살표와 조향·날씨를 눌러 선택해'],
 ['F1    닫기','닫기    ×'],
 ['ENTER     다시 타기','다시 타기'],
 ['T     리플레이','리플레이']
])
const BU=GPUBufferUsage,TU=GPUTextureUsage
const formats=['','rgba8unorm','rgba16float','depth32float','rg11b10ufloat','rgba32float','r8unorm','bgra8unorm']
const drawLayout={arrayStride:40,attributes:[0,1,2,3].map(i=>({shaderLocation:i,offset:i*12,format:i===3?'float32':'float32x3'}))}
const historyLayout={arrayStride:40,attributes:[{shaderLocation:4,offset:0,format:'float32x3'}]}
const instanceLayout={arrayStride:64,stepMode:'instance',attributes:[4,5,6,7].map(i=>({shaderLocation:i,offset:(i-4)*16,format:'float32x4'}))}
const combineAlpha={color:{operation:'add',srcFactor:'src-alpha',dstFactor:'one-minus-src-alpha'},alpha:{operation:'add',srcFactor:'zero',dstFactor:'one'}}
const add={operation:'add',srcFactor:'one',dstFactor:'one'}
export async function adapterForGame(compact=false){
 if(!navigator.gpu)throw Error('WebGPU를 사용할 수 없어요. 최신 Chrome 또는 Edge에서 HTTPS 주소로 열어 주세요.')
 const a=await navigator.gpu.requestAdapter(/Windows/.test(navigator.userAgent)?{}:{powerPreference:'high-performance'})
 if(!a)throw Error('사용할 GPU가 없어요. 브라우저 설정에서 그래픽 가속을 켜 주세요.')
 const l=a.limits
 if(l.maxSampledTexturesPerShaderStage<16||l.maxTextureDimension2D<8192)throw Error('이 기기의 WebGPU 한도가 부족해. 텍스처 16개와 8192 크기 이상을 지원하는 GPU가 필요해.')
 compact=compact||l.maxSampledTexturesPerShaderStage<27
 const requiredFeatures=['float32-filterable','rg11b10ufloat-renderable','float32-blendable','timestamp-query'].filter(f=>a.features.has(f))
 const requiredLimits={maxTextureDimension2D:Math.min(compact?8192:16384,l.maxTextureDimension2D),maxSampledTexturesPerShaderStage:compact?16:27}
 const device=await a.requestDevice({label:'Virgin valley',requiredLimits,requiredFeatures})
 return {a,device,compact}
}
export class MountainGPU{
 constructor(canvas,device,progress,report){
    this.touchHints=matchMedia('(pointer:coarse)');this.canvas=canvas;this.d=device;this.q=device.queue
    this.progress=progress;this.report=report
    const ctx=this.ctx=canvas.getContext('webgpu')
    this.format=navigator.gpu.getPreferredCanvasFormat()
    ctx.configure({device,format:this.format,alphaMode:'opaque',usage:TU.RENDER_ATTACHMENT|TU.COPY_SRC})
    this.ids=new Map();this.serial=0;this.slots=new Int32Array(48)
    this.ubos=[];this.uni=-1;this.uniCount=0;this.batch=1
    this.pipelines=new Map();this.shaders={};this.mipPipes=new Map()
    this.pendingFree=[];this.staged=[];this.cmd=null;this.pass=null;this.prev=null
    this.clearDepth=undefined;this.wipe=false
    this.org=0;this.setupMS=0;this.canvasView=null;this.encoderTime=0;this.draws=0;this.tris=0
    this.maxSide=device.limits.maxTextureDimension2D
    this.compact=device.limits.maxSampledTexturesPerShaderStage===16
    this.hiFloat=device.features.has('float32-filterable')
    this.floatBlend=device.features.has('float32-blendable')&&this.hiFloat
    this.skyFormat=device.features.has('rg11b10ufloat-renderable')?'rg11b10ufloat':'rgba16float'
    const linear={magFilter:'linear',minFilter:'linear',mipmapFilter:'linear'}
    const tile={...linear,addressModeU:'repeat',addressModeV:'repeat',addressModeW:'repeat'}
    this.samplers=[tile,linear,{...linear,mipmapFilter:'nearest',compare:'less-equal'},{...tile,maxAnisotropy:8},{}].map(v=>device.createSampler(v))
    this.textCache=new Map();this.textPixels=0
    this.textBoard=new OffscreenCanvas(2048,768)
    this.pen=this.textBoard.getContext('2d',{willReadFrequently:true})
    this.fallback=this.texture(1,1,1,false)
    this.vs='';this.fs=''
 }
 async compile(src){
   const jobs=[]
   for(let [name,code] of Object.entries(src)){
     const mod=this.d.createShaderModule({label:name,code})
     const bindings=[...code.matchAll(/@binding\((\d+)u?\)/g)].map(m=>Number(m[1]))
     this.shaders[name]={mod,bindings}
     jobs.push(mod.getCompilationInfo().then(r=>{
       const failures=r.messages.filter(m=>m.type==='error')
       if(failures.length)throw Error(name+' WGSL '+failures.map(e=>e.lineNum+' '+e.message).slice(0,3).join('\n'))
     }))
   }
   await Promise.all(jobs)
 }
 attach(core){this.core=core}
 data(p,n){return this.core.HEAPU8.subarray(p>>>0,(p>>>0)+n)}
 object(id){
   const r=this.ids.get(id)
   if(!r)throw Error('GPU 리소스 누락 '+id)
   return r
 }
 release(id){
   const a=this.ids.get(id)
   if(!a)return
   if(a.tex)this.pendingFree.push(a.tex)
   else for(const b of a.buffers)this.pendingFree.push(b)
   this.ids.delete(id)
 }
 encoder(){return this.cmd??=this.d.createCommandEncoder({label:'Ridgeline frame'})}
 endPass(nextDepth=0){
   // D3D clears are immediate. WebGPU defers a clear to the next render
   // pass. Keep it when binding the athlete velocity target on the same
   // depth view, or flush it here if the view is about to be detached.
   if(!this.pass&&(this.wipe||(this.clearDepth!==undefined&&this.depth!==nextDepth)))this.begin()
   if(this.pass){this.pass.end();this.pass=null}
   this.prev=null
 }
 submit(){
    this.endPass()
    if(this.cmd){this.q.submit([this.cmd.finish()]);this.cmd=null}
    for(const f of this.pendingFree)f.destroy()
    this.pendingFree.length=0
    this.canvasView=null;this.batch++;this.uniCount=0
 }
 buffer(p,length,role){
    const id=++this.serial,n=Math.max(4,Math.ceil(length/4)*4)
    const use=(role===2?BU.INDEX:BU.VERTEX)|BU.COPY_DST
    const desc={size:n,usage:use,label:(role===2?'indices ':'mesh ')+id}
    const buf=this.d.createBuffer({...desc,mappedAtCreation:!!p})
    if(p){new Uint8Array(buf.getMappedRange(),0,length).set(this.data(p,length));buf.unmap()}
    this.ids.set(id,{id,desc,buffers:[buf],active:buf,batch:0,cursor:0})
    return id
 }
 upload(id,p,n){
    const a=this.object(id)
    if(a.batch!==this.batch){a.batch=this.batch;a.cursor=0}
    const k=a.cursor++
    a.active=a.buffers[k]??=this.d.createBuffer(a.desc)
    this.q.writeBuffer(a.active,0,this.data(p,n))
 }
 parameters(p,n){
    const k=this.uniCount++
    const u=this.ubos[k]??=this.d.createBuffer({size:n,usage:BU.COPY_DST|BU.UNIFORM,label:'frame block '+k})
    this.uni=k;this.q.writeBuffer(u,0,this.data(p,n))
    this.prev=null
 }
 texture(w,h,kind,mips,layers=1,tag=''){
    const id=++this.serial
    // The single-channel contact atlas is vertically pooled on smaller adapters.
    if(kind===6&&h>this.maxSide)h=Math.floor(h/2)
    const format=kind===4?this.skyFormat:kind===5&&(!this.hiFloat||h>1&&!this.floatBlend)?'rgba16float':formats[kind]
    const levels=mips?Math.floor(Math.log2(Math.max(w,h)))+1:1
    const label=tag||[id,w,h,format].join(' ')
    const tex=this.d.createTexture({label,size:[w,h,layers],format,mipLevelCount:levels,
        usage:TU.TEXTURE_BINDING|TU.COPY_DST|TU.COPY_SRC|TU.RENDER_ATTACHMENT})
    const view=tex.createView({label,dimension:layers>1?'2d-array':'2d'})
    const rt=tex.createView({dimension:'2d',mipLevelCount:1,arrayLayerCount:1})
    this.ids.set(id,{id,tex,view,rt,w,h,layers,levels,format,kind})
    return id
 }
 pixels(id,p,stride,x,y,w,h){
    const a=this.object(id)
    const bpp=a.kind===6?1:a.kind===5?16:4
    const len=(h-1)*stride+w*bpp
    let src=this.data(p,len)
    if(a.kind===6&&h===2*a.h&&x===0&&y===0&&w===a.w){
       const reduced=new Uint8Array(a.w*a.h)
       for(let j=0;j<a.h;j++){
          const k=2*j*stride
          for(let i=0;i<w;i++)reduced[j*w+i]=(src[k+i]+src[k+stride+i]+1)>>1
       }
       src=reduced;h=a.h;stride=w
    }
    if(a.kind===5&&!this.hiFloat){
       const src32=this.core.HEAPF32.subarray(p>>>2,(p>>>2)+(len>>>2))
       if(typeof Float16Array==='function')src=Float16Array.from(src32)
       else {
          // Write half floats on browsers with the base WebGPU feature set.
          src=new Uint16Array(src32.length)
          const bits=new Uint32Array(src32.buffer,src32.byteOffset,src32.length)
          for(let i=0;i<bits.length;i++){
            const v=bits[i],e=((v>>>23)&255)-112,m=v&8388607
            const r=e>=31?31744:e>0?e*1024+((m+4096)>>>13):e>=-10?((m+8388608+(1<<(13-e)))>>>(14-e)):0
            src[i]=((v>>>16)&32768)|r
          }
       }
       stride/=2
    }
    this.q.writeTexture({texture:a.tex,origin:[x,y]},src,{bytesPerRow:stride},[w,h])
 }
 copy(dst,src){
   this.endPass()
   const from=this.object(src),to=this.object(dst)
   this.encoder().copyTextureToTexture({texture:from.tex},{texture:to.tex},[to.w,to.h])
 }
 chain(id,layer=0){
    this.endPass()
    const a=this.object(id)
    const {tex,format,levels}=a
    if(levels<2)return
    let pipe=this.mipPipes.get(format)
    if(!pipe){
      const mod=this.d.createShaderModule({label:'downsample '+format,code:fullScreen+
        '@group(0) @binding(0) var image:texture_2d<f32>; @group(0) @binding(1) var s:sampler;'+
        '@fragment fn mip(v:Point)->@location(0) vec4f { return textureSampleLevel(image,s,v.uv,0.0); }'})
      pipe=this.d.createRenderPipeline({label:'mip '+format,layout:'auto',vertex:{module:mod,entryPoint:'quad'},fragment:{module:mod,entryPoint:'mip',targets:[{format}]}})
      this.mipPipes.set(format,pipe)
    }
    const enc=this.encoder(),layout=pipe.getBindGroupLayout(0)
    const view=i=>tex.createView({dimension:'2d',baseMipLevel:i,mipLevelCount:1,baseArrayLayer:layer,arrayLayerCount:1})
    let previous=view(0)
    for(let l=1;l<levels;l++){
      const output=view(l)
      const pass=enc.beginRenderPass({colorAttachments:[{view:output,loadOp:'clear',clearValue:[0,0,0,0],storeOp:'store'}]})
      const bind=this.d.createBindGroup({layout,entries:[{binding:0,resource:previous},{binding:1,resource:this.samplers[1]}]})
      pass.setPipeline(pipe);pass.setBindGroup(0,bind);pass.draw(3);pass.end()
      previous=output
    }
 }
 target(c,d,extra,flow,state,blend){
    this.endPass(d)
    this.colors=c?[c,extra,flow].filter(Boolean):[]
    this.depth=d;this.state=state;this.blend=blend
 }
 clear(v){
   if(this.pass)this.endPass()
   if(v<0)this.wipe=true
   else this.clearDepth=v
 }
 vertex(v){if(this.vs!==v){this.vs=v;this.prev=null}}
 fragment(f){if(this.fs!==f){this.fs=f;this.prev=null}}
 bind(v,i,v2){
   this.buffers=[this.object(v).active,v2?this.object(v2).active:null]
   this.index=i?this.object(i).active:null
   this.lastMesh=null
 }
 begin(){
   const comp=id=>{
      if(id===-1){
        if(!this.canvasView)this.canvasView=this.ctx.getCurrentTexture().createView()
        return this.canvasView
      }
      return this.object(id).rt
   }
   const colorAttachments=this.colors.map(id=>({view:comp(id),loadOp:this.wipe||id===-1?'clear':'load',storeOp:'store',clearValue:[0,0,0,0]}))
   const desc={colorAttachments,label:this.vs+' / '+this.fs}
   if(this.depth)desc.depthStencilAttachment={view:comp(this.depth),depthClearValue:this.clearDepth??0,depthLoadOp:this.clearDepth===undefined?'load':'clear',depthStoreOp:'store'}
   this.pass=this.encoder().beginRenderPass(desc);this.prev=null;this.lastMesh=null
   // Subsequent passes (terrain, sky and dust) load this frame's depth.
   this.clearDepth=undefined;this.wipe=false
 }
 pipeline(){
   const fmts=this.colors.map(i=>i===-1?this.format:this.object(i).format)
   const key=[this.vs,this.fs,fmts.join('/'),this.state,this.blend].join(':')
   let item=this.pipelines.get(key)
   if(item)return item
   const v=this.shaders[this.vs],f=this.fs&&this.shaders[this.fs]
   const buffers=this.vs==='FullVS'?[]:[drawLayout]
   if(this.vs==='AthleteVS')buffers.push(historyLayout)
   if(this.vs.startsWith('Scenery'))buffers.push(instanceLayout)
   const pd={label:key,layout:'auto',vertex:{module:v.mod,entryPoint:this.vs,buffers},primitive:{topology:'triangle-list',frontFace:'cw',cullMode:'none'}}
   if(this.depth)pd.depthStencil={format:'depth32float',depthWriteEnabled:true,depthCompare:this.state===2?'less-equal':'greater-equal'}
   if(f){
     const blend=this.blend===1?combineAlpha:this.blend===2?{color:add,alpha:add}:undefined
     pd.fragment={module:f.mod,entryPoint:this.fs,targets:fmts.map(format=>({format,blend}))}
   }
   const pipe=this.d.createRenderPipeline(pd)
   const bindings=[...new Set([...v.bindings,...(f?.bindings??[])])]
   item={pipe,bindings,key,cache:new Map(),layout:bindings.length?pipe.getBindGroupLayout(0):null}
   this.pipelines.set(key,item)
   return item
 }
 group(item){
    if(!item.layout)return
    const {bindings,cache}=item
    let sig=''
    for(const b of bindings)if(b<60)sig+='.'+(b?this.slots[b-1]:this.uni)
    let group=cache.get(sig)
    if(!group){
       const entries=bindings.map(binding=>{
         let resource
         if(binding===0)resource={buffer:this.ubos[this.uni]}
         else if(binding>=60)resource=this.samplers[binding-60]
         else {
           const n=this.slots[binding-1]
           resource=this.object(n||this.fallback).view
         }
         return {binding,resource}
       })
       group=this.d.createBindGroup({label:item.key,layout:item.layout,entries})
       if(cache.size>=24)cache.delete(cache.keys().next().value)
       cache.set(sig,group)
    }
    this.pass.setBindGroup(0,group)
 }
 draw(n,first,indexed,count,base,offset){
   if(!n||!count)return
   if(!this.pass)this.begin()
   if(!this.prev){
     const item=this.pipeline()
     this.pass.setPipeline(item.pipe);this.group(item);this.prev=item
     this.lastMesh=null
   }
   if(this.vs!=='FullVS'&&this.buffers!==this.lastMesh){
     this.pass.setVertexBuffer(0,this.buffers[0])
     if(this.buffers[1])this.pass.setVertexBuffer(1,this.buffers[1])
     if(this.index)this.pass.setIndexBuffer(this.index,'uint32')
     this.lastMesh=this.buffers
   }
   if(indexed)this.pass.drawIndexed(n,count,first,base,offset)
   else this.pass.draw(n,count,first,offset)
   this.draws++;this.tris+=n*count/3
 }
 text(str,height,font,tracking,dx,dy,ptr,stride,rows){
    // Coverage only. The native premultiplied HUD compositor blends the
    // actual colours with the same integer operations as the Windows game.
    if(this.touchHints.matches)str=touchHints.get(str)??str
    const key=font+'|'+height+'|'+tracking+'|'+str
    let rec=this.textCache.get(key)
    if(!rec){
      const face=['"Malgun Gothic",sans-serif','"Malgun Gothic",sans-serif','Bahnschrift,Arial,sans-serif','"Segoe UI Black",Arial,sans-serif','"Arial Black",Arial,sans-serif','Consolas,monospace','"Segoe UI",sans-serif'][font]||'Arial,sans-serif'
      const weight=font===1||font===5||font===6?400:font===2?650:900
      const css=(font===4?'italic ':'')+weight+' '+Math.max(7,Math.round(height*(font===4?1.007:font===2?.98:font===3?1:.976)))+'px '+face
      const c=this.pen
      c.font=css;c.letterSpacing=tracking+'px'
      const m=c.measureText(str)
      const width=Math.ceil(m.width),h=Math.ceil(height)
      rec={width,h,css,stamp:0,bytes:null}
      if(this.textCache.size>380||this.textPixels>12582912){this.textCache.clear();this.textPixels=0}
      this.textCache.set(key,rec)
    }
    if(ptr&&stride>0&&rows>0){
      const stamp=stride*65536+rows
      if(rec.stamp!==stamp){
        if(this.textBoard.width<stride||this.textBoard.height<rows){
          this.textBoard.width=Math.max(stride,2048);this.textBoard.height=Math.max(rows,768)
        }
        const c=this.pen
        c.clearRect(0,0,stride,rows);c.font=rec.css;c.letterSpacing=tracking+'px'
        c.fillStyle='#fff';c.textBaseline='middle';c.fillText(str,dx,dy+rec.h*(font===4?.61:font===3?.61:font===0?.60:.59))
        const mask=c.getImageData(0,0,stride,rows).data
        const alpha=new Uint8Array(stride*rows)
        for(let i=0;i<alpha.length;i++)alpha[i]=mask[i*4+3]
        rec.bytes=alpha;rec.stamp=stamp;this.textPixels+=alpha.length
      }
      this.core.HEAPU8.set(rec.bytes,ptr>>>0)
    }
    return rec.width+(rec.h<<16)
 }
}
export const fullScreen='struct Point{ @builtin(position) p:vec4f, @location(0) uv:vec2f }'+
 '@vertex fn quad(@builtin(vertex_index)i:u32)->Point{let uv=vec2f(f32((i<<1u)&2u),f32(i&2u));return Point(vec4f(uv*vec2f(2.,-2.)+vec2f(-1.,1.),0.,1.),uv);}'
