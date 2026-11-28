import test from "node:test";
import assert from "node:assert/strict";
import worker,{PROVIDERS,runFallback,callProvider} from "./worker.mjs";
const png=Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j2V8AAAAASUVORK5CYII=","base64"));
const image={bytes:png,mime:"image/png"},data=Buffer.from(png).toString("base64");
const env={ALLOWED_ORIGIN:"https://example.com",TURNSTILE_SITE_KEY:"public",TURNSTILE_SECRET_KEY:"secret",MERGE_LIMITER:{limit:async()=>({success:true})},SEEDREAM_MODEL:"test-model",QWEN_BASE_URL:"https://test.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1"};
for(const p of PROVIDERS)env[p.key]="test-"+p.id;
test("sequential failures stop at FLUX, later providers are not called",async()=>{
  const calls=[],events=[];
  await runFallback([image,image],env,e=>events.push(e),new AbortController().signal,async id=>{
    calls.push(id);if(id!=="flux")throw Error("upstream failed");return image;
  });
  assert.deepEqual(calls,["gemini","openai","flux"]);
  assert.deepEqual(events.filter(e=>e.status==="failed").map(e=>e.id),["gemini","openai"]);
  assert.equal(events.find(e=>e.type==="result").id,"flux");
  assert.deepEqual(events.filter(e=>e.status==="skipped").map(e=>e.id),["seedream","qwen","grok"]);
  assert.equal(events.at(-1).success,true);
});
test("all six failures produce a terminal failure",async()=>{
  const calls=[],events=[];
  await runFallback([image,image],env,e=>events.push(e),new AbortController().signal,async id=>{calls.push(id);throw Error("network");});
  assert.deepEqual(calls,PROVIDERS.map(p=>p.id));
  assert.equal(events.filter(e=>e.status==="failed").length,6);
  assert.equal(events.at(-1).success,false);
});
test("missing credentials skip immediately without a request",async()=>{
  const events=[];
  await runFallback([image,image],{},e=>events.push(e),new AbortController().signal,async()=>assert.fail("should not call"));
  assert.equal(events.filter(e=>e.status==="unconfigured").length,6);
});
test("cancellation stops the chain",async()=>{
  const controller=new AbortController(),calls=[];
  await assert.rejects(runFallback([image,image],env,()=>{},controller.signal,async id=>{
    calls.push(id);controller.abort();throw controller.signal.reason;
  }));
  assert.deepEqual(calls,["gemini"]);
});
test("invalid output continues to the next provider",async()=>{
  const calls=[],events=[];
  await runFallback([image,image],env,e=>events.push(e),new AbortController().signal,async id=>{
    calls.push(id);return id==="gemini"?{bytes:new Uint8Array(100),mime:"image/png"}:image;
  });
  assert.deepEqual(calls,["gemini","openai"]);
  assert.equal(events.find(e=>e.type==="result").id,"openai");
});
test("config never exposes secrets and rejects wrong origins",async()=>{
  const response=await worker.fetch(new Request("https://backend/config",{headers:{Origin:"https://example.com"}}),env,{});
  const text=await response.text();assert.equal(response.status,200);assert.ok(!text.includes("test-gemini"));assert.ok(!text.includes("secret"));
  const config=JSON.parse(text);assert.equal(config.providers.filter(p=>p.enabled).length,6);
  const denied=await worker.fetch(new Request("https://backend/config",{headers:{Origin:"https://attacker.example"}}),env,{});
  assert.equal(denied.status,403);
  const protectedResponse=await worker.fetch(new Request("https://backend/merge",{method:"POST",headers:{Origin:env.ALLOWED_ORIGIN}}),{...env,TURNSTILE_SECRET_KEY:""},{});
  assert.equal(protectedResponse.status,503);
});
test("rate limit rejects request before reading photos or calling providers",async()=>{
  const response=await worker.fetch(new Request("https://backend/merge",{method:"POST",headers:{Origin:env.ALLOWED_ORIGIN,"CF-Connecting-IP":"192.0.2.1","Content-Type":"application/json"},body:"{}"}),{...env,MERGE_LIMITER:{limit:async()=>({success:false})}},{});
  assert.equal(response.status,429);
});
test("all six adapters send two inputs with a fixed prompt and parse image replies",async()=>{
  for(const provider of PROVIDERS){
    const seen=[];
    const fake=async(url,options={})=>{
      seen.push({url:String(url),options});
      if(provider.id==="flux"){
        if(seen.length===1)return Response.json({polling_url:"https://api.bfl.ai/v1/get_result?id=test"});
        return Response.json({status:"Ready",result:{sample:data}});
      }
      if(provider.id==="gemini")return Response.json({candidates:[{content:{parts:[{inlineData:{mimeType:"image/png",data}}]}}]});
      return Response.json({data:[{b64_json:data}]});
    };
    const result=await callProvider(provider.id,[image,image],env,new AbortController().signal,fake);
    assert.deepEqual(result.bytes,png);
    const body=seen[0].options.body;
    if(provider.id==="openai"){assert.equal(body.getAll("image[]").length,2);assert.ok(body.get("prompt").includes("panoramic"));}
    else{
      const json=JSON.parse(body);
      if(provider.id==="gemini")assert.equal(json.contents[0].parts.filter(p=>p.inlineData).length,2);
      if(provider.id==="flux"){assert.ok(json.input_image);assert.ok(json.input_image_2);}
      if(["seedream","qwen"].includes(provider.id))assert.equal(json.image.length,2);
      if(provider.id==="grok")assert.equal(json.images.length,2);
    }
  }
});
test("HTTP quota and credential errors have safe messages",async()=>{
  await assert.rejects(callProvider("grok",[image,image],env,new AbortController().signal,async()=>new Response("private signed url",{status:429})),/Quota or rate limit reached/);
  await assert.rejects(callProvider("openai",[image,image],env,new AbortController().signal,async()=>new Response("private secret",{status:401})),/Credentials rejected/);
});
test("FLUX never forwards a key to an unexpected polling host",async()=>{
  let calls=0;
  await assert.rejects(callProvider("flux",[image,image],env,new AbortController().signal,async()=>{calls++;return Response.json({polling_url:"https://attacker.example/result"});}),/Invalid FLUX polling URL/);
  assert.equal(calls,1);
});

