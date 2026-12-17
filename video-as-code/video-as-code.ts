// Video-as-code adapters (Boss screenshots 2026-12-17). Original Nova code;
// no third-party code/assets copied. Licence notes checked 2026-12-17:
// HyperFrames Apache-2.0, Manim Community MIT, MoviePy MIT, FFmpeg LGPL/GPL
// (use system binary, do not bundle), Remotion source-available: free for
// individuals/teams<=3/nonprofits, company licence above that - gated.
export const VIDEO_AS_CODE_VERSION="video_as_code_2026_12_17";
const vacClean=(s:any,n=200)=>String(s??"").replace(/[<>"'`\\]/g,"").replace(/\s+/g," ").trim().slice(0,n);
export const VAC_ADAPTERS=[
 {id:"ffmpeg_local",name:"FFmpeg (local/CI)",licence:"LGPL/GPL binary - invoke, do not bundle",costUsd:0,
  bestFor:"assembly, captions, motion-graphics renders, final MP4",photorealHuman:false,status:"active_local"},
 {id:"moviepy",name:"MoviePy (Python)",licence:"MIT",costUsd:0,
  bestFor:"clip compositing/editing glue on FFmpeg",photorealHuman:false,status:"template_ready"},
 {id:"manim_community",name:"Manim Community (Python)",licence:"MIT",costUsd:0,
  bestFor:"math/science explainer animation",photorealHuman:false,status:"template_ready"},
 {id:"hyperframes",name:"HyperFrames by HeyGen (HTML/CSS/JS)",licence:"Apache-2.0",costUsd:0,
  bestFor:"HTML motion graphics to deterministic MP4, agent-authored",photorealHuman:false,status:"template_ready"},
 {id:"remotion",name:"Remotion (React/TypeScript)",licence:"Source-available: free individual/team<=3/nonprofit; company licence above",costUsd:0,
  bestFor:"React motion graphics, data-driven video",photorealHuman:false,status:"licence_gated_template"},
 {id:"github_actions",name:"GitHub Actions render CI",licence:"GitHub terms; free minutes limits apply",costUsd:0,
  bestFor:"cloud render of code templates, artifact MP4 download",photorealHuman:false,status:"workflow_ready_not_pushed"}];
export function videoAsCodeStatus(){return {version:VIDEO_AS_CODE_VERSION,adapters:VAC_ADAPTERS,
 honestLimit:"Video-as-code = motion graphics/explainer/assembly. It does NOT generate photoreal humans; that still needs a capable generative model or filmed/3D assets.",
 paidGeneration:false,maxJobUsd:0,githubPush:"not_pushed_boss_approval_required"};}
export function compileVideoAsCode(input:any={}){
 const title=vacClean(input.title,80)||"NOVA MOTION — Video as Code";
 const story=vacClean(input.story,500)||"A mother dragon searches the city for her baby.";
 const adapter=VAC_ADAPTERS.find(a=>a.id===input.adapter)?.id??"hyperframes";
 const scenes=story.split(/[.!?]+/).map((s:string)=>s.trim()).filter(Boolean).slice(0,6)
  .map((text:string,i:number)=>({id:`scene_0${i+1}`,text:vacClean(text,160),durationSec:4,
   caption:vacClean(text,90),motion:i%3===0?"fade_rise":i%3===1?"slide_left":"scale_in"}));
 if(!scenes.length)scenes.push({id:"scene_01",text:story,durationSec:4,caption:story.slice(0,90),motion:"fade_rise"});
 const total=scenes.reduce((a:number,s:any)=>a+s.durationSec,0);
 const templates={
  hyperframesHtml:`<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;background:#120826;color:#fff;font-family:system-ui}.scene{position:absolute;inset:0;display:grid;place-items:center;font-size:48px;padding:60px;text-align:center}</style></head><body>${scenes.map((s:any,i:number)=>`<section class="scene" data-start="${i*4}" data-duration="4">${s.caption}</section>`).join("")}<script>/* seekable timeline: window.__seek=(t)=>{document.querySelectorAll('.scene').forEach((e,i)=>e.style.opacity=(t>=i*4&&t<(i+1)*4)?1:0)} */</script></body></html>`,
  manimPython:`from manim import *\nclass NovaScene(Scene):\n    def construct(self):\n${scenes.map((s:any)=>`        t=Text(${JSON.stringify(s.caption)},font_size=36); self.play(FadeIn(t,shift=UP)); self.wait(3); self.play(FadeOut(t))`).join("\n")}\n# render: manim -qm nova_scene.py NovaScene`,
  moviepyPython:`from moviepy import ColorClip, TextClip, CompositeVideoClip, concatenate_videoclips\nclips=[]\n${scenes.map((s:any)=>`clips.append(CompositeVideoClip([ColorClip((960,540),color=(18,8,38),duration=4),TextClip(text=${JSON.stringify(s.caption)},font_size=42,color="white",size=(860,None),method="caption").with_position("center").with_duration(4)]))`).join("\n")}\nconcatenate_videoclips(clips).write_videofile("nova-video-as-code.mp4",fps=24)`,
  remotionTsx:`// LICENCE GATE: free only individual/team<=3/nonprofit; company licence above.\nimport {AbsoluteFill,Sequence,useCurrentFrame,interpolate} from "remotion";\nconst scenes=${JSON.stringify(scenes.map((s:any)=>s.caption))};\nexport const NovaVideo=()=>{const f=useCurrentFrame();return <AbsoluteFill style={{background:"#120826",color:"#fff",fontFamily:"system-ui"}}>{scenes.map((t,i)=><Sequence key={i} from={i*96} durationInFrames={96}><AbsoluteFill style={{justifyContent:"center",alignItems:"center",fontSize:48,padding:60,textAlign:"center",opacity:interpolate(f,[i*96,i*96+12],[0,1])}}>{t}</AbsoluteFill></Sequence>)}</AbsoluteFill>};`,
  githubActionsYaml:`name: Render NOVA video-as-code\non: {workflow_dispatch: {}}\npermissions: {contents: read}\njobs:\n  render:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n      - uses: actions/setup-python@v5\n        with: {python-version: "3.11"}\n      - run: sudo apt-get update && sudo apt-get install -y ffmpeg\n      - run: python3 scripts/video-as-code-render.py --out rendered-video.mp4\n      - uses: actions/upload-artifact@v4\n        with: {name: rendered-video, path: rendered-video.mp4}`};
 return {version:VIDEO_AS_CODE_VERSION,title,adapter,scenes,totalDurationSec:total,
  adapters:VAC_ADAPTERS,templates,providerCalled:false,saved:false,
  honestLimit:videoAsCodeStatus().honestLimit,
  security:["templates are original Nova code, no copied third-party code/assets",
   "user text is stripped of markup/quote characters before templating",
   "GitHub workflow is manual-dispatch only, contents:read, not pushed without Boss approval",
   "Remotion template carries licence gate; HyperFrames/Manim/MoviePy preferred for unrestricted free use"]};}
