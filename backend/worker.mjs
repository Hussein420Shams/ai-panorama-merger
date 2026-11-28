// Cloudflare Worker: credentials belong in Worker secrets, never index.html.
export const PROVIDERS = [
  {id:"gemini",name:"Gemini",key:"GEMINI_API_KEY"},
  {id:"openai",name:"OpenAI",key:"OPENAI_API_KEY"},
  {id:"flux",name:"FLUX",key:"BFL_API_KEY"},
  {id:"seedream",name:"Seedream",key:"SEEDREAM_API_KEY"},
  {id:"qwen",name:"Qwen Image",key:"QWEN_API_KEY"},
  {id:"grok",name:"Grok Imagine",key:"XAI_API_KEY"},
];
export const PROMPT = "Merge these two overlapping photographs into one continuous panoramic photograph. Image 1 is the left view, image 2 the right view. Locate corresponding scene details, align the shared area with consistent perspective, and retain each real object exactly once. Preserve architecture, people, text, colors, and scene details. Match exposure and white balance and blend the overlap without visible seams or ghosting. Do not invent objects or produce a collage, split screen, border, text, or watermark. Prefer a wide landscape canvas. Return one finished panorama.";
const MAX_BODY=8500000, MAX_IMAGE=12*1024*1024;
class PublicError extends Error {
  constructor(message,code="request_failed",status=400){super(message);this.code=code;this.status=status;}
}
function configured(p,env) {
  return !!env[p.key] && (p.id!=="seedream" || !!env.SEEDREAM_MODEL) && (p.id!=="qwen" || !!env.QWEN_BASE_URL);
}
function publicConfig(env) {
  const protectedBackend=!!(env.TURNSTILE_SITE_KEY && env.TURNSTILE_SECRET_KEY && env.MERGE_LIMITER);
  return {providers:PROVIDERS.map(p=>({id:p.id,enabled:protectedBackend&&configured(p,env)})),turnstileSiteKey:protectedBackend?env.TURNSTILE_SITE_KEY:null};
}
async function boundedBytes(response,max) {
  if(Number(response.headers.get("content-length"))>max) throw new PublicError("Image or response is too large.","invalid_output");
  if(!response.body) throw new PublicError("The provider returned no image.","no_image");
  const reader=response.body.getReader(),chunks=[];let length=0;
  try {while(true){const {done,value}=await reader.read();if(done)break;length+=value.length;if(length>max)throw new PublicError("Image or response is too large.","invalid_output");chunks.push(value);}}
  catch(error){await reader.cancel().catch(()=>{});throw error;}
  finally{reader.releaseLock();}
  const bytes=new Uint8Array(length);let offset=0;for(const part of chunks){bytes.set(part,offset);offset+=part.length;}return bytes;
}
function sniff(bytes) {
  if(bytes.length<32) return null;
  if(bytes[0]===137 && bytes[1]===80 && bytes[2]===78 && bytes[3]===71 && bytes[4]===13 && bytes[5]===10 && bytes[6]===26 && bytes[7]===10) return "image/png";
  if(bytes[0]===255 && bytes[1]===216 && bytes[2]===255) return "image/jpeg";
  if(String.fromCharCode(...bytes.slice(0,4))==="RIFF" && String.fromCharCode(...bytes.slice(8,12))==="WEBP")return "image/webp";
  return null;
}
function toBase64(bytes){let text="";for(let i=0;i<bytes.length;i+=32768)text+=String.fromCharCode(...bytes.subarray(i,i+32768));return btoa(text);}
function decodeImage(value,max=MAX_IMAGE) {
  if(typeof value!=="string" || value.length>Math.ceil(max*4/3)+128)throw new PublicError("Image data is too large or invalid.","invalid_image");
  const base64=value.replace(/^data:image\/(?:png|jpeg|webp);base64,/,"");
  if(!/^[A-Za-z0-9+/]+={0,2}$/.test(base64))throw new PublicError("The provider returned invalid image data.","invalid_output");
  let bytes;try {bytes=Uint8Array.from(atob(base64),c=>c.charCodeAt(0));}catch{throw new PublicError("Invalid image encoding.","invalid_image");}
  const mime=sniff(bytes);
  if(!mime || bytes.length>max)throw new PublicError("No usable PNG, JPEG, or WebP image was returned.","invalid_output");
  return {bytes,mime};
}
async function jsonRequest(url,options,signal,fetcher) {
  const response=await fetcher(url,{...options,signal,redirect:"error"});
  if(!response.ok) {
    // Do not expose upstream error bodies: they may include credentials or signed URLs.
    await response.body?.cancel();
    const status=response.status;
    if(status===429)throw new PublicError("Quota or rate limit reached.","quota",status);
    if(status===401||status===403)throw new PublicError("Credentials rejected or model access unavailable.","credentials",status);
    if(status===404)throw new PublicError("The configured model is unavailable.","model",status);
    if(status>=500)throw new PublicError("Provider temporarily unavailable.","unavailable",status);
    throw new PublicError("The provider could not accept this image request.","request_failed",status);
  }
  try{return JSON.parse(new TextDecoder().decode(await boundedBytes(response,20*1024*1024)));}
  catch(error){if(error instanceof PublicError)throw error;throw new PublicError("The provider returned an unreadable response.","invalid_output");}
}
const jsonOptions=(key,body)=>({method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+key},body:JSON.stringify(body)});
async function getImage(value,signal,fetcher) {
  if(typeof value!=="string")throw new PublicError("No image was returned.","no_image");
  if(!value.startsWith("https://"))return decodeImage(value);
  let url;try{url=new URL(value);}catch{throw new PublicError("Invalid output URL.","invalid_output");}
  // Provider-returned URLs only. Never accept arbitrary image URLs from visitors.
  if(url.username||url.password||url.port||url.hostname==="localhost"||/^[\d.]+$/.test(url.hostname)||url.hostname.includes(":")||!url.hostname.includes("."))throw new PublicError("Invalid output host.","invalid_output");
  const response=await fetcher(url.href,{signal,redirect:"error"});
  if(!response.ok){await response.body?.cancel();throw new PublicError("Could not retrieve the generated image.","invalid_output");}
  const bytes=await boundedBytes(response,MAX_IMAGE),mime=sniff(bytes);
  if(!mime)throw new PublicError("The provider returned a file that is not a supported image.","invalid_output");
  return {bytes,mime};
}
function firstImage(data) {return data?.data?.[0]?.b64_json || data?.data?.[0]?.url;}
export async function callProvider(id,images,env,signal,fetcher=fetch) {
  let result;
  if(id==="gemini") {
    const model=env.GEMINI_MODEL||"gemini-nano-banana-2.1";
    result=await jsonRequest("https://generativelanguage.googleapis.com/v1beta/models/"+encodeURIComponent(model)+":generateContent",{
      method:"POST",headers:{"Content-Type":"application/json","x-goog-api-key":env.GEMINI_API_KEY},
      body:JSON.stringify({contents:[{role:"user",parts:[{text:PROMPT},...images.map(i=>({inlineData:{mimeType:i.mime,data:toBase64(i.bytes)}}))]}],generationConfig:{responseModalities:["TEXT","IMAGE"],imageConfig:{aspectRatio:"16:9"}}})
    },signal,fetcher);
    const part=result.candidates?.flatMap(c=>c.content?.parts||[]).find(p=>p.inlineData?.data);
    return getImage(part?.inlineData?.data,signal,fetcher);
  }
  if(id==="openai") {
    const form=new FormData();
    form.set("model",env.OPENAI_MODEL||"gpt-image-2.6-flare");
    form.set("prompt",PROMPT);form.set("n","1");form.set("size","1536x1024");form.set("quality","medium");form.set("output_format","png");
    images.forEach((image,i)=>form.append("image[]",new Blob([image.bytes],{type:image.mime}),i===0?"left.jpg":"right.jpg"));
    result=await jsonRequest("https://api.openai.com/v1/images/edits",{method:"POST",headers:{Authorization:"Bearer "+env.OPENAI_API_KEY},body:form},signal,fetcher);
  } else if(id==="flux") {
    result=await jsonRequest("https://api.bfl.ai/v1/"+encodeURIComponent(env.FLUX_MODEL||"flux-2-pro"),{
      method:"POST",headers:{"Content-Type":"application/json","x-key":env.BFL_API_KEY},
      body:JSON.stringify({prompt:PROMPT,input_image:toBase64(images[0].bytes),input_image_2:toBase64(images[1].bytes),width:1536,height:864,output_format:"png"})
    },signal,fetcher);
    const polling=new URL(result.polling_url);
    if(polling.protocol!=="https:"||!(polling.hostname==="api.bfl.ai"||polling.hostname.endsWith(".bfl.ai"))||polling.username||polling.password||polling.port)throw new PublicError("Invalid FLUX polling URL.","invalid_output");
    while(true) {
      signal.throwIfAborted();
      await new Promise((resolve,reject)=>{
        const abort=()=>{clearTimeout(timer);reject(signal.reason);};
        const timer=setTimeout(()=>{signal.removeEventListener("abort",abort);resolve();},5000);
        signal.addEventListener("abort",abort,{once:true});
      });
      result=await jsonRequest(polling.href,{headers:{"x-key":env.BFL_API_KEY}},signal,fetcher);
      if(result.status==="Ready")return getImage(result.result?.sample,signal,fetcher);
      if(["Error","Failed","Request Moderated","Content Moderated"].includes(result.status))throw new PublicError("FLUX could not complete this request.","request_failed");
    }
  } else if(id==="seedream") {
    result=await jsonRequest("https://ark.ap-southeast.bytepluses.com/api/v3/images/generations",jsonOptions(env.SEEDREAM_API_KEY,{
      model:env.SEEDREAM_MODEL,prompt:PROMPT,image:images.map(i=>"data:"+i.mime+";base64,"+toBase64(i.bytes)),size:"2K",response_format:"b64_json"
    }),signal,fetcher);
  } else if(id==="qwen") {
    const base=new URL(env.QWEN_BASE_URL);
    if(base.protocol!=="https:"||!base.hostname.endsWith(".aliyuncs.com")||base.username||base.password||base.port)throw new PublicError("Qwen region endpoint is not configured correctly.","configuration");
    result=await jsonRequest(base.href.replace(/\/$/,"")+"/images/generations",jsonOptions(env.QWEN_API_KEY,{
      model:env.QWEN_MODEL||"qwen-image-3.0-pro",prompt:PROMPT,image:images.map(i=>"data:"+i.mime+";base64,"+toBase64(i.bytes)),n:1,size:"1536x1024",response_format:"b64_json"
    }),signal,fetcher);
  } else if(id==="grok") {
    result=await jsonRequest("https://api.x.ai/v1/images/edits",jsonOptions(env.XAI_API_KEY,{
      model:env.GROK_MODEL||"grok-imagine-image-2.0",prompt:PROMPT,images:images.map(i=>({type:"image_url",url:"data:"+i.mime+";base64,"+toBase64(i.bytes)})),aspect_ratio:"16:9",response_format:"b64_json",n:1
    }),signal,fetcher);
  } else throw new PublicError("Unknown provider.","configuration");
  return getImage(firstImage(result),signal,fetcher);
}
export async function runFallback(images,env,emit,signal,invoke=callProvider) {
  for(let index=0;index<PROVIDERS.length;index++) {
    signal.throwIfAborted();
    const provider=PROVIDERS[index];
    if(!configured(provider,env)) {emit({type:"status",id:provider.id,status:"unconfigured",detail:"Not configured"});continue;}
    emit({type:"status",id:provider.id,status:"running",detail:"Creating a panorama…"});
    const controller=new AbortController(), onAbort=()=>controller.abort(signal.reason);
    signal.addEventListener("abort",onAbort,{once:true});
    const timer=setTimeout(()=>controller.abort(new DOMException("Provider timed out","TimeoutError")),150000);
    try {
      const image=await invoke(provider.id,images,env,controller.signal);
      signal.throwIfAborted();
      if(!image?.bytes || !sniff(image.bytes))throw new PublicError("No usable image was returned.","invalid_output");
      emit({type:"result",id:provider.id,mime:image.mime,data:toBase64(image.bytes)});
      for(const remaining of PROVIDERS.slice(index+1))emit({type:"status",id:remaining.id,status:configured(remaining,env)?"skipped":"unconfigured",detail:configured(remaining,env)?"Not needed":"Not configured"});
      emit({type:"done",success:true});return;
    } catch(error) {
      if(signal.aborted)throw signal.reason;
      const detail=controller.signal.aborted?"Request timed out.":error instanceof PublicError?error.message:"Connection to provider failed.";
      emit({type:"status",id:provider.id,status:"failed",detail});
    } finally {clearTimeout(timer);signal.removeEventListener("abort",onAbort);}
  }
  emit({type:"done",success:false,detail:"No available provider returned a usable image. Check the reasons above and try again."});
}
export default {
  async fetch(request,env,ctx) {
    const origin=request.headers.get("Origin")||"", allowed=env.ALLOWED_ORIGIN;
    const headers={"Access-Control-Allow-Origin":allowed||"","Vary":"Origin","Cache-Control":"no-store","X-Content-Type-Options":"nosniff"};
    const reply=(body,status=200)=>Response.json(body,{status,headers});
    if(!allowed || origin!==allowed)return reply({error:"This website is not allowed to use this backend."},403);
    if(request.method==="OPTIONS")return new Response(null,{status:204,headers:{...headers,"Access-Control-Allow-Methods":"GET,POST,OPTIONS","Access-Control-Allow-Headers":"Content-Type"}});
    const path=new URL(request.url).pathname;
    if(path==="/config" && request.method==="GET")return reply(publicConfig(env));
    if(path!=="/merge" || request.method!=="POST")return reply({error:"Not found."},404);
    try {
      if(!env.TURNSTILE_SECRET_KEY||!env.TURNSTILE_SITE_KEY||!env.MERGE_LIMITER)throw new PublicError("Cloud processing is not configured yet.","configuration",503);
      if(!PROVIDERS.some(p=>configured(p,env)))throw new PublicError("No cloud provider is configured yet.","configuration",503);
      if(!request.headers.get("content-type")?.startsWith("application/json"))throw new PublicError("Expected JSON.","input");
      const ip=request.headers.get("CF-Connecting-IP");
      if(!ip)throw new PublicError("Could not verify this request.","verification",403);
      const {success}=await env.MERGE_LIMITER.limit({key:ip});
      if(!success)throw new PublicError("Too many merge attempts. Please wait a minute.","rate_limit",429);
      const body=JSON.parse(new TextDecoder().decode(await boundedBytes(request,MAX_BODY)));
      if(typeof body.token!=="string"||body.token.length>2048)throw new PublicError("Complete the verification and try again.","verification",403);
      const verify=await jsonRequest("https://challenges.cloudflare.com/turnstile/v0/siteverify",{
        method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({secret:env.TURNSTILE_SECRET_KEY,response:body.token,remoteip:ip})
      },AbortSignal.timeout(15000),fetch);
      if(!verify.success||verify.hostname!==new URL(allowed).hostname||verify.action!=="panorama")throw new PublicError("Verification expired or failed. Please try again.","verification",403);
      if(!Array.isArray(body.images)||body.images.length!==2)throw new PublicError("Exactly two images are required.","input");
      const images=body.images.map(value=>decodeImage(value,3*1024*1024));
      const controller=new AbortController(),abort=()=>controller.abort(new DOMException("Cancelled","AbortError"));
      request.signal.addEventListener("abort",abort,{once:true});
      const encoder=new TextEncoder();let heartbeat;
      const stream=new ReadableStream({
        start(streamController) {
          const emit=event=>{controller.signal.throwIfAborted();streamController.enqueue(encoder.encode(JSON.stringify(event)+"\n"));};
          heartbeat=setInterval(()=>{try{emit({type:"heartbeat"});}catch{abort();}},10000);
          const job=runFallback(images,env,emit,controller.signal).catch(()=>{
            if(!controller.signal.aborted)try{emit({type:"done",success:false,detail:"Cloud processing stopped unexpectedly. Please try again."});}catch{}
          }).finally(()=>{
            clearInterval(heartbeat);request.signal.removeEventListener("abort",abort);
            try{streamController.close();}catch{}
          });
          ctx.waitUntil(job);
        },
        cancel(){abort();clearInterval(heartbeat);}
      });
      return new Response(stream,{headers:{...headers,"Content-Type":"application/x-ndjson; charset=utf-8"}});
    } catch(error) {
      const safe=error instanceof PublicError?error:new PublicError("Could not process this request. Please try again.");
      return reply({error:safe.message,code:safe.code},safe.status);
    }
  }
};

