// Tier for adapters exposing only the WebGPU baseline of 16 sampled
// textures. Keep all shader equations and place 11 read-only maps in
// extra layers of the original scanned surface texture array.
import {fullScreen} from './gpu.mjs'
const layout=[['Rock',1],['Signs',7],['Scrub',12],['Sponsor',20],['MesoNormals',23],
  ['Habitat',21],['Regional',22],['Runoff',27],['Delta',28],['Scarp',34],['Patina',35]]
export function compactPrograms(shaders){
  for(const pass of ['ScenePS','TerrainPS','AthletePS','StillPS']){
    let src=shaders[pass]
    for(let k=0;k<layout.length;k++){
       const [name,slot]=layout[k]
       const decl='@group(0u) @binding('+(slot+1)+'u) var '+name+' : texture_2d<f32>;'
       if(!src.includes(decl))continue
       src=src.replace(decl,'')
       for(const op of ['textureSample','textureSampleLevel']){
          const key=op+'('+name+','
          let begin
          while((begin=src.indexOf(key))>=0){
            const first=begin+key.length
            let depth=0,pos=first,comma=false
            for(;pos<src.length;pos++){
              const c=src[pos]
              if(c==='(')depth++
              if(c===')'){if(depth===0)break;depth--}
              if(c===','&&depth===0){if(comma)break;comma=true}
            }
            if(!comma||pos>=src.length)throw Error('재질 변환 오류 '+name)
            src=src.slice(0,begin)+op+'(ScanBase,'+src.slice(first,pos)+', '+(34+k)+'i'+src.slice(pos)
          }
       }
    }
    shaders[pass]=src
  }
}
export function packMaps(g,texture){
  const d=g.d
  const code=fullScreen+
   '@group(0) @binding(0) var image:texture_2d<f32>; @group(0) @binding(1) var s:sampler;'+
   '@fragment fn pack(v:Point)->@location(0) vec4f {return textureSample(image,s,v.uv);}'
  const mod=d.createShaderModule({code,label:'compact colour, normals and mask maps'})
  const pipe=d.createRenderPipeline({layout:'auto',vertex:{module:mod,entryPoint:'quad'},fragment:{module:mod,entryPoint:'pack',targets:[{format:'rgba8unorm'}]}})
  for(let k=0;k<layout.length;k++){
     const id=g.slots[layout[k][1]]
     const base=g.object(id),dest=g.object(texture)
     const view=dest.tex.createView({dimension:'2d',baseArrayLayer:34+k,arrayLayerCount:1,mipLevelCount:1})
     const source=d.createBindGroup({layout:pipe.getBindGroupLayout(0),entries:[{binding:0,resource:base.view},{binding:1,resource:g.samplers[1]}]})
     const pass=g.encoder().beginRenderPass({colorAttachments:[{view,loadOp:'clear',storeOp:'store'}]})
     pass.setPipeline(pipe);pass.setBindGroup(0,source);pass.draw(3);pass.end()
     g.chain(texture,34+k)
  }
  g.submit()
}