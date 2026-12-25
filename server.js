// Schooling server — zero external dependencies, Node >= 18
// Env: PORT, ADMIN_PASSWORD, ADMIN_EMAIL, TOKEN_SECRET,
//      SUPABASE_URL + SUPABASE_SERVICE_KEY (durable storage; without them the
//      local DATA_DIR is ephemeral on Render free and data is lost on deploy),
//      SUPABASE_BUCKET (default schooling-files),
//      MAILJET_API_KEY, MAILJET_SECRET_KEY, MAILJET_SENDER,
//      BREVO_API_KEY, SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM, DATA_DIR
const http = require('http'), fs = require('fs'), path = require('path'),
      crypto = require('crypto'), net = require('net'), tls = require('tls');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(path.join(DATA_DIR, 'proofs'), {recursive:true});
fs.mkdirSync(path.join(DATA_DIR, 'videos'), {recursive:true});
fs.mkdirSync(path.join(DATA_DIR, 'voice'), {recursive:true});
fs.mkdirSync(path.join(DATA_DIR, 'covers'), {recursive:true});
fs.mkdirSync(path.join(DATA_DIR, 'promo'), {recursive:true});
fs.mkdirSync(path.join(DATA_DIR, 'lessons'), {recursive:true});
fs.mkdirSync(path.join(DATA_DIR, 'suggestions'), {recursive:true});
const DB_FILE = path.join(DATA_DIR, 'db.json');
const FILE_KINDS = ['proofs','videos','voice','covers','promo','lessons','suggestions'];
// ---- durable storage (Supabase Postgres + Storage via REST, no dependencies) ----
// With SUPABASE_URL + SUPABASE_SERVICE_KEY set, the whole db state (accounts,
// password hashes, enrollments, documents metadata, lessons, messages) lives
// in Postgres table schooling_state and uploaded files live in a private
// Storage bucket, so Render deploys/restarts and app updates cannot wipe
// students. DATA_DIR becomes only a local cache. Without the env vars the
// server falls back to local files (ephemeral on Render free: data lost).
// If only one of the two env vars is set, or Supabase cannot be reached at
// boot, the server refuses to start instead of silently starting empty and
// overwriting good data. Setup: supabase-setup.sql + DURABLE-STORAGE-SETUP.md
const SB_URL = (process.env.SUPABASE_URL||'').trim().replace(/\/+$/,'');
const SB_KEY = (process.env.SUPABASE_SERVICE_KEY||'').trim();
const SB_BUCKET = (process.env.SUPABASE_BUCKET||'schooling-files').trim();
const DURABLE = !!(SB_URL && SB_KEY);
const storageState = {mode: DURABLE?'supabase':'local', lastSavedAt:null, lastError:null};
let db = {users:{}, videos:[], courses:[], activationCodes:[], messages:[], settings:{whatsappNumber:'',contactEmail:'schoolingedu057@gmail.com',bkashNumber:'',nagadNumber:'',facebookUrl:'',youtubeUrl:'',instagramUrl:'',websiteBannerTitle:'',websiteBannerSubtitle:'',websiteServicesText:'',websitePlayStoreText:''}, codeSettings:{prefix:'RAC',suffix:'WALIUR'}};
try { db = JSON.parse(fs.readFileSync(DB_FILE,'utf8')); } catch(e) {}
function logActivity(type,email,detail){if(!Array.isArray(db.activity))db.activity=[];db.activitySeq=Math.max(0,parseInt(db.activitySeq)||0)+1;db.activity.unshift({id:crypto.randomBytes(6).toString('hex'),seq:db.activitySeq,type,email,detail,at:new Date().toISOString()});
  if(db.activity.length>1000)db.activity.length=1000;}
// Per-course enrollment; legacy user.status/proofFile mirror the RAC course.
function enrollment(u,courseId){
  if(!u.enrollments) u.enrollments={};
  if(!u.enrollments[courseId]) u.enrollments[courseId]= courseId==='rac'
    ? {status:u.status||'pending',proofFile:u.proofFile||null,proofAt:u.proofAt||null,approvedAt:u.approvedAt||null}
    : {status:'pending',proofFile:null,proofAt:null,approvedAt:null};
  return u.enrollments[courseId];
}
function syncLegacy(u){ if(!(db.courses||[]).find(c=>c.id==='rac'))return; const e=enrollment(u,'rac');
  u.status=e.status; u.proofFile=e.proofFile; u.proofAt=e.proofAt; u.approvedAt=e.approvedAt; }
const cleanSemester=v=>{const n=parseInt(v,10);return n>=1&&n<=8?n:null;};
const cleanCategory=v=>['english','semester','general'].includes(String(v||'').toLowerCase())?String(v).toLowerCase():null;
const DEPARTMENTS=['Mechanical','Electrical','Computer','Power','Civil','Electronics','Architecture','Textile','Automobile','Other'];
const cleanDepartment=v=>DEPARTMENTS.find(d=>d.toLowerCase()===String(v||'').trim().toLowerCase())||'';
const WEBSITE_DEFAULTS={bannerTitle:'Diploma Learning, made easy',bannerSubtitle:'Online courses for diploma students in Bangladesh — clear video lessons, notes, live class updates and teacher support.',servicesText:'Chapter-wise Bangla video lessons, exam-ready notes, live class, super suggestions and teacher help — everything a diploma student needs in one app.',playStoreText:'Schooling app is coming to Google Play Store soon. Until then, download the app directly from this website.'};
function publicTeachers(){return (Array.isArray(db.teachers)?db.teachers:[])
 .map((t,i)=>({name:String(t.name||'').trim().slice(0,100),subject:String(t.subject||'').trim().slice(0,120),bio:String(t.intro||t.bio||'').trim().slice(0,600),studiedAt:String(t.studiedAt||'').trim().slice(0,200),photo:(typeof t.photo==='string'&&(/^(data:image\/(jpeg|png|webp);base64,|https:\/\/)/.test(t.photo)))?t.photo:'',order:Number.isFinite(+t.order)?+t.order:i+1,_i:i}))
 .filter(t=>t.name&&t.name!=='Teacher Name'&&!/placeholder/i.test(t.bio)&&!/placeholder/i.test(t.studiedAt))
 .sort((a,b)=>a.order-b.order||a._i-b._i).map(({_i,...t})=>t);}
function websiteSettings(){const s=db.settings||{};return{bannerTitle:s.websiteBannerTitle||WEBSITE_DEFAULTS.bannerTitle,bannerSubtitle:s.websiteBannerSubtitle||WEBSITE_DEFAULTS.bannerSubtitle,servicesText:s.websiteServicesText||WEBSITE_DEFAULTS.servicesText,playStoreText:s.websitePlayStoreText||WEBSITE_DEFAULTS.playStoreText};}
function normalizeDb(){
if(!db.users||typeof db.users!=='object'||Array.isArray(db.users)) db.users={};
if(!db.permanentlyDeleted||typeof db.permanentlyDeleted!=='object'||Array.isArray(db.permanentlyDeleted)) db.permanentlyDeleted={courses:[],products:[]};
['courses','products'].forEach(k=>{ if(!Array.isArray(db.permanentlyDeleted[k]))db.permanentlyDeleted[k]=[];
  db.permanentlyDeleted[k]=[...new Set(db.permanentlyDeleted[k].map(x=>String(x||'')).filter(Boolean))]; });
if(!Array.isArray(db.courses)) db.courses=[];
db.courses=db.courses.filter(c=>!db.permanentlyDeleted.courses.includes(c.id));
if(Array.isArray(db.products)) db.products=db.products.filter(pr=>!db.permanentlyDeleted.products.includes(pr.id));
if(!db.courses.find(c=>c.id==='rac')&&!db.permanentlyDeleted.courses.includes('rac'))
  db.courses.unshift({id:'rac',name:'Refrigeration and Air Conditioning (RAC) Course',
    price:100,oldPrice:260,isFree:false,semester:3,category:'semester',department:'Mechanical',bkash:'',nagad:'',createdAt:new Date().toISOString()});
if(!Array.isArray(db.videos)) db.videos=[];
if(!Array.isArray(db.lessons)) db.lessons=[];
if(!Array.isArray(db.suggestions)) db.suggestions=[];
if(!Array.isArray(db.activationCodes)) db.activationCodes=[];
if(!Array.isArray(db.messages)) db.messages=[];
if(!Array.isArray(db.notices)) db.notices=[];
db.notices.forEach(n=>{if(!Array.isArray(n.readBy))n.readBy=[];if(!Array.isArray(n.deletedBy))n.deletedBy=[];});
if(!Array.isArray(db.activity)) db.activity=[];
{ // Updates badge seen baseline (durable): every activity gets a rising
  // seq; db.activitySeenSeq = newest seq admin already opened. Badge =
  // entries with seq above it, so opening Updates clears it and only
  // NEW updates show 1,2,3... again. First migration keeps today's
  // existing badge (today's updates unseen, older ones already seen).
  db.activity=db.activity.filter(a=>a&&typeof a==='object');
  if(db.activity.some(a=>!(parseInt(a.seq)>0))){
    let n=0; for(let i=db.activity.length-1;i>=0;i--)db.activity[i].seq=++n;
    db.activitySeq=Math.max(n,parseInt(db.activitySeq)||0);
  } else db.activitySeq=Math.max(parseInt(db.activitySeq)||0,...db.activity.map(a=>parseInt(a.seq)||0),0);
  if(!(parseInt(db.activitySeenSeq)>=0)||db.activitySeenSeq==null){
    let todayKey;try{todayKey=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Dhaka',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());}catch(e){todayKey=new Date().toISOString().slice(0,10);}
    const dhakaKey=d=>{try{return new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Dhaka',year:'numeric',month:'2-digit',day:'2-digit'}).format(d);}catch(e){return d.toISOString().slice(0,10);}};
    const todaySeqs=db.activity.filter(a=>{const d=new Date(a.at);return !isNaN(d)&&dhakaKey(d)===todayKey;}).map(a=>a.seq);
    db.activitySeenSeq=todaySeqs.length?Math.min(...todaySeqs)-1:db.activitySeq;
  }
  db.activitySeenSeq=Math.min(db.activitySeq,Math.max(0,parseInt(db.activitySeenSeq)||0));
}
{ // Website analytics (durable): counts only + hashed visitor ids.
  // No IP address, name, email or raw user-agent is ever stored.
  if(!db.analytics||typeof db.analytics!=='object'||Array.isArray(db.analytics))db.analytics={};
  const an=db.analytics;
  an.totalViews=Math.max(0,parseInt(an.totalViews)||0);
  an.totalDownloads=Math.max(0,parseInt(an.totalDownloads)||0);
  if(!an.visitors||typeof an.visitors!=='object'||Array.isArray(an.visitors))an.visitors={};
  if(!an.days||typeof an.days!=='object'||Array.isArray(an.days))an.days={};
  if(!an.sources||typeof an.sources!=='object'||Array.isArray(an.sources))an.sources={};
  ['render','github','other'].forEach(k=>{if(!an.sources[k]||typeof an.sources[k]!=='object')an.sources[k]={views:0,downloads:0};
    an.sources[k].views=Math.max(0,parseInt(an.sources[k].views)||0);
    an.sources[k].downloads=Math.max(0,parseInt(an.sources[k].downloads)||0);});
  Object.keys(an.days).forEach(k=>{const d=an.days[k];
    if(!d||typeof d!=='object'||!/^\d{4}-\d{2}-\d{2}$/.test(k)){delete an.days[k];return;}
    d.views=Math.max(0,parseInt(d.views)||0);d.downloads=Math.max(0,parseInt(d.downloads)||0);
    if(!d.visitors||typeof d.visitors!=='object'||Array.isArray(d.visitors))d.visitors={};
    if(!d.sources||typeof d.sources!=='object'||Array.isArray(d.sources))d.sources={};
    ['render','github','other'].forEach(src=>{if(!d.sources[src]||typeof d.sources[src]!=='object')d.sources[src]={views:0,downloads:0};
      d.sources[src].views=Math.max(0,parseInt(d.sources[src].views)||0);
      d.sources[src].downloads=Math.max(0,parseInt(d.sources[src].downloads)||0);});});
  an.resetAt=(typeof an.resetAt==='string'&&an.resetAt)?an.resetAt:null;
  // Seen baseline for the admin Website Views badge: how many of today's
  // (Dhaka) views the admin has already opened/seen. Badge = today - seen,
  // so after opening, only NEW views show. Durable across devices/deploys.
  if(!an.seen||typeof an.seen!=='object'||Array.isArray(an.seen))an.seen={date:null,views:0};
  an.seen.date=/^\d{4}-\d{2}-\d{2}$/.test(String(an.seen.date||''))?an.seen.date:null;
  an.seen.views=Math.max(0,parseInt(an.seen.views)||0);
  // Migrate pre-history totals into today's (Dhaka) daily row so the
  // daily/weekly/monthly chart starts from the real existing numbers
  // (e.g. today's views/visitors/downloads) instead of from zero.
  // Idempotent: once day rows add up to the totals this does nothing.
  { let todayKey; try{todayKey=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Dhaka',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());}catch(e){todayKey=new Date().toISOString().slice(0,10);}
    let sumViews=0,sumDownloads=0; const seenVisitors=new Set();
    Object.values(an.days).forEach(d=>{sumViews+=d.views;sumDownloads+=d.downloads;
      Object.keys(d.visitors).forEach(h=>seenVisitors.add(h));});
    const missingVisitors=Object.keys(an.visitors).filter(h=>!seenVisitors.has(h));
    if(an.totalViews>sumViews||an.totalDownloads>sumDownloads||missingVisitors.length){
      if(!an.days[todayKey])an.days[todayKey]={views:0,downloads:0,visitors:{},
        sources:{render:{views:0,downloads:0},github:{views:0,downloads:0},other:{views:0,downloads:0}}};
      const td=an.days[todayKey];
      if(an.totalViews>sumViews)td.views+=an.totalViews-sumViews;
      if(an.totalDownloads>sumDownloads)td.downloads+=an.totalDownloads-sumDownloads;
      missingVisitors.forEach(h=>{td.visitors[h]=1;});
    } }
}
if(!db.settings) db.settings={whatsappNumber:'',contactEmail:'schoolingedu057@gmail.com',bkashNumber:'',nagadNumber:'',facebookUrl:'',youtubeUrl:'',instagramUrl:'',websiteBannerTitle:'',websiteBannerSubtitle:'',websiteServicesText:'',websitePlayStoreText:''};
if(db.settings.bkashNumber==null)db.settings.bkashNumber='';if(db.settings.nagadNumber==null)db.settings.nagadNumber='';
if(!db.settings.contactEmail) db.settings.contactEmail='schoolingedu057@gmail.com';
['facebookUrl','youtubeUrl','instagramUrl','websiteBannerTitle','websiteBannerSubtitle','websiteServicesText','websitePlayStoreText'].forEach(k=>{if(db.settings[k]==null)db.settings[k]='';});
if(!Array.isArray(db.teachers)) db.teachers=[
 {id:'t1',name:'Teacher',intro:'Founder and main teacher of Schooling. RAC course teacher.',studiedAt:'Studied at: (placeholder - edit from admin)',photo:''},
 {id:'t2',name:'Teacher Name',intro:'Teacher introduction will be added here.',studiedAt:'Studied at: (placeholder - edit from admin)',photo:''},
 {id:'t3',name:'Teacher Name',intro:'Teacher introduction will be added here.',studiedAt:'Studied at: (placeholder - edit from admin)',photo:''}];
(db.teachers||[]).forEach(t=>{ if(t.name==='Waliur Sir') t.name='Teacher';
  if(t.intro) t.intro=t.intro.replace(/Waliur Sir/g,'Teacher');
  if(t.studiedAt&&t.studiedAt.indexOf('DUET')===0) t.studiedAt='Studied at: (placeholder - edit from admin)'; });
if(db.codeSettings&&db.codeSettings.suffix==='WALIUR') db.codeSettings.suffix='TEACHER';
if(!db.home) db.home={};
db.home={servicesVideoUrl:'',accountVideoUrl:'',buyVideoUrl:'',servicesVideoFile:'',accountVideoFile:'',buyVideoFile:'',
 liveClass:{title:'Live Class',time:'Time will be announced soon',link:'',note:'Live class link and time will appear here.'},...db.home};
if(!db.home.liveClass) db.home.liveClass={title:'Live Class',time:'',link:'',note:''};
if(!db.home.liveClasses||typeof db.home.liveClasses!=='object') db.home.liveClasses={};
const RAC_DESC='Video classes and notes for Refrigeration and Air Conditioning (RAC), Chapters 1 to 6. Every topic is explained with an animation video following the book figure, with a 10-mark answer note. Chapters 7 to 10 are coming soon.';
db.courses.forEach(c=>{c.comingSoon=!!c.comingSoon;c.isFree=c.comingSoon?false:!!c.isFree;c.category=cleanCategory(c.category)||(c.id==='rac'?'semester':(cleanSemester(c.semester)?'semester':'general'));c.semester=c.category==='semester'?(cleanSemester(c.semester)||(c.id==='rac'?3:null)):null;c.department=cleanDepartment(c.department)||(c.id==='rac'?'Mechanical':'');if(!c.description)c.description=c.id==='rac'?RAC_DESC:'Course details will be added here. What is included and how it is taught - editable from admin.';});
if(!Array.isArray(db.products)) db.products=[
 {id:'rac-book',name:'RAC Book',price:300,oldPrice:450,bkash:'',nagad:'',photo:'',description:'Refrigeration and Air Conditioning (RAC) course book with Schooling cover.',createdAt:new Date().toISOString()},
 {id:'schooling-jersey',name:'Schooling Logo Jersey',price:350,oldPrice:500,bkash:'',nagad:'',photo:'',description:'Premium navy jersey with gold trim, gold graduation cap and handwriting Schooling logo on the chest. Size will be confirmed by phone.',createdAt:new Date().toISOString()}];
if(Array.isArray(db.products)) db.products=db.products.filter(pr=>!db.permanentlyDeleted.products.includes(pr.id));
if(!Array.isArray(db.productOrders)) db.productOrders=[];
if(!db.codeSettings) db.codeSettings={prefix:'RAC',suffix:'TEACHER'};
if(!db.appControl||typeof db.appControl!=='object') db.appControl={};
db.appControl={maintenance:false,maintenanceMessage:'Schooling is under maintenance. Please try again later.',slowMode:false,slowDelayMs:2000,updatedAt:null,...db.appControl};
db.appControl.slowDelayMs=Math.min(5000,Math.max(500,parseInt(db.appControl.slowDelayMs)||2000));
if(db.takaResetAt&&isNaN(Date.parse(db.takaResetAt)))db.takaResetAt=null;
{ // Special Accounts (owner's group): emails added in admin get every
  // course open + screenshot/record/share allowed in the app. Stored as a
  // durable list so it survives deploys/app updates; may be added before
  // that person creates their account.
  const seen=new Set(), list=[];
  (Array.isArray(db.specialAccounts)?db.specialAccounts:[]).forEach(x=>{
    const em=String((x&&x.email)||x||'').trim().toLowerCase();
    if(!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(em)||seen.has(em))return;
    seen.add(em); list.push({email:em,addedAt:(x&&x.addedAt)||null}); });
  db.specialAccounts=list; }
db.videos.forEach(v=>{ if(!v.courseId) v.courseId='rac'; v.chapter=Math.min(100,Math.max(1,parseInt(v.chapter)||1)); });
{ // One Gmail = one student: merge any duplicate keys (case/space) so the
  // same student never appears twice (unverified + verified) or counts twice.
  const merged={};
  Object.entries(db.users||{}).forEach(([k,u])=>{ if(!u||typeof u!=='object')return;
    const em=String(u.email||k||'').trim().toLowerCase(); if(!em)return; u.email=em;
    const prev=merged[em];
    if(!prev){merged[em]=u;return;}
    const keep=(prev.verified!==false)?prev:u, other=keep===prev?u:prev;
    keep.verified=(prev.verified!==false||u.verified!==false);
    keep.enrollments=keep.enrollments||{};
    Object.entries(other.enrollments||{}).forEach(([cid,e])=>{
      const cur=keep.enrollments[cid];
      if(!cur||(cur.status!=='approved'&&e.status==='approved'))keep.enrollments[cid]=e;});
    keep.profile={...(other.profile||{}),...(keep.profile||{})};
    if(!keep.deviceId)keep.deviceId=other.deviceId||null;
    merged[em]=keep; });
  db.users=merged; }
Object.values(db.users||{}).forEach(u=>{ if(db.courses.find(c=>c.id==='rac'))enrollment(u,'rac'); syncLegacy(u); if(typeof normalizeDeviceMode==='function')normalizeDeviceMode(u); });
}
function writeLocalCache(snapshot){
  try{ const tmp=DB_FILE+'.tmp'; fs.writeFileSync(tmp, snapshot); fs.renameSync(tmp, DB_FILE); }
  catch(e){ console.log('local cache write failed:', e.message); }
}
async function sbFetch(pathname, opts={}, timeoutMs=20000){
  const r = await fetch(SB_URL+pathname, {...opts, signal:AbortSignal.timeout(timeoutMs),
    headers:{apikey:SB_KEY, Authorization:'Bearer '+SB_KEY, ...(opts.headers||{})}});
  return r;
}
async function pushRemoteState(snapshot){
  const r = await sbFetch('/rest/v1/schooling_state?on_conflict=id', {method:'POST',
    headers:{'Content-Type':'application/json', Prefer:'resolution=merge-duplicates,return=minimal'},
    body:JSON.stringify({id:'main', data:JSON.parse(snapshot), updated_at:new Date().toISOString()})});
  if(!r.ok) throw new Error('Supabase state save failed '+r.status+': '+(await r.text()).slice(0,300));
  storageState.lastSavedAt = new Date().toISOString(); storageState.lastError = null;
}
let saveTimer=null, saveChain=Promise.resolve();
function queueRemoteSave(snapshot){
  const p = saveChain.then(()=>pushRemoteState(snapshot));
  // Chain itself never stays rejected (later saves still run), but the
  // returned promise rejects so callers that await it (teacher save,
  // flushSave) learn the durable write failed instead of claiming success.
  saveChain = p.catch(e=>{ storageState.lastError=e.message; console.log('DURABLE SAVE FAILED:', e.message); });
  return p;
}
function save(){ clearTimeout(saveTimer); saveTimer=setTimeout(()=>{
  const snapshot = JSON.stringify(db,null,1);
  writeLocalCache(snapshot);
  if(DURABLE) queueRemoteSave(snapshot).catch(()=>{});
}, 50); }
async function flushSave(){
  // Always snapshot the CURRENT db (a caller may have mutated it without
  // calling save() first, e.g. teacher add) and await the durable write.
  if(saveTimer){ clearTimeout(saveTimer); saveTimer=null; }
  const snapshot = JSON.stringify(db,null,1);
  writeLocalCache(snapshot);
  if(DURABLE) await queueRemoteSave(snapshot);
}
const MIME = {'.jpg':'image/jpeg','.jpeg':'image/jpeg','.png':'image/png','.webp':'image/webp',
  '.mp4':'video/mp4','.webm':'video/webm','.pdf':'application/pdf','.mp3':'audio/mpeg',
  '.ogg':'audio/ogg','.m4a':'audio/mp4','.wav':'audio/wav'};
function safeFileName(file){
  const f = String(file||'');
  if(!f || path.basename(f)!==f) throw new Error('bad file name');
  return f;
}
// Write a file locally AND to durable storage. Throws if the durable upload
// fails, so the API never tells a student "document received" when the
// document would vanish on the next deploy.
function httpErr(status,msg){const e=new Error(msg);e.status=status;e.publicMsg=msg;return e;}
function magicOk(file,buf){
  const ext=path.extname(file).toLowerCase();
  if(!buf||buf.length<12) return false;
  if(ext==='.jpg'||ext==='.jpeg') return buf[0]===0xff&&buf[1]===0xd8&&buf[2]===0xff;
  if(ext==='.png') return buf.subarray(0,8).equals(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]));
  if(ext==='.webp') return buf.subarray(0,4).toString()==='RIFF'&&buf.subarray(8,12).toString()==='WEBP';
  if(ext==='.mp4'||ext==='.m4a') return buf.subarray(4,8).toString()==='ftyp';
  if(ext==='.webm'||ext==='.ogg') return ext==='.webm'?(buf[0]===0x1a&&buf[1]===0x45&&buf[2]===0xdf&&buf[3]===0xa3):buf.subarray(0,4).toString()==='OggS';
  if(ext==='.mp3') return buf.subarray(0,3).toString()==='ID3'||(buf[0]===0xff&&(buf[1]&0xe0)===0xe0);
  if(ext==='.wav') return buf.subarray(0,4).toString()==='RIFF'&&buf.subarray(8,12).toString()==='WAVE';
  if(ext==='.pdf') return buf.subarray(0,5).toString()==='%PDF-';
  return false;
}
async function storeFile(kind, file, buf){
  file = safeFileName(file);
  if(!Buffer.isBuffer(buf)||!buf.length) throw httpErr(400,'Uploaded file is empty.');
  if(buf.length > 49*1024*1024) throw httpErr(400,'File is too large (max 49MB). Please upload a smaller file or use a video URL.');
  if(!magicOk(file,buf)) throw httpErr(400,'Uploaded file type does not match its contents. Please upload a valid file.');
  if(DURABLE && buf.length > 49*1024*1024)
    throw new Error('File is too large for durable storage (max 49MB). Please upload a smaller file or use a video URL.');
  fs.writeFileSync(path.join(DATA_DIR,kind,file), buf);
  if(!DURABLE) return;
  const r = await sbFetch('/storage/v1/object/'+SB_BUCKET+'/'+kind+'/'+encodeURIComponent(file),
    {method:'POST', headers:{'Content-Type':MIME[path.extname(file).toLowerCase()]||'application/octet-stream','x-upsert':'true'}, body:buf}, 120000);
  if(!r.ok) throw new Error('Durable storage upload failed '+r.status+': '+(await r.text()).slice(0,300));
}
// Local cache path for a file, downloading it from durable storage first if
// this instance does not have it (fresh deploy/restart). Null if not found.
async function ensureFile(kind, file){
  file = safeFileName(file);
  const fp = path.join(DATA_DIR,kind,file);
  if(fs.existsSync(fp)) return fp;
  if(!DURABLE) return null;
  const r = await sbFetch('/storage/v1/object/'+SB_BUCKET+'/'+kind+'/'+encodeURIComponent(file), {}, 120000);
  if(r.status===404||r.status===400) return null;
  if(!r.ok) throw new Error('Durable storage download failed '+r.status);
  fs.writeFileSync(fp, Buffer.from(await r.arrayBuffer()));
  return fp;
}
async function deleteFile(kind, file){
  if(!file) return;
  file = safeFileName(file);
  try{ fs.unlinkSync(path.join(DATA_DIR,kind,file)); }catch(e){}
  if(!DURABLE) return;
  try{
    const r = await sbFetch('/storage/v1/object/'+SB_BUCKET, {method:'DELETE',
      headers:{'Content-Type':'application/json'}, body:JSON.stringify({prefixes:[kind+'/'+file]})});
    if(!r.ok) console.log('durable delete failed', kind, file, r.status);
  }catch(e){ console.log('durable delete failed', kind, file, e.message); }
}
async function uploadLocalFiles(){
  for(const kind of FILE_KINDS){
    const dir = path.join(DATA_DIR,kind);
    for(const f of fs.readdirSync(dir)){
      const fp = path.join(dir,f);
      if(f.startsWith('.') || !fs.statSync(fp).isFile()) continue;
      await storeFile(kind, f, fs.readFileSync(fp));
      console.log('migrated local file to durable storage:', kind+'/'+f);
    }
  }
}
async function initStorage(){
  if((SB_URL && !SB_KEY) || (!SB_URL && SB_KEY))
    throw new Error('Set BOTH SUPABASE_URL and SUPABASE_SERVICE_KEY (only one is set). Refusing to start on ephemeral local storage.');
  if(!DURABLE){
    normalizeDb();
    console.warn('WARNING: SUPABASE_URL/SUPABASE_SERVICE_KEY not set - using LOCAL storage. On Render free this is wiped on every deploy/restart (students, passwords, documents lost). See DURABLE-STORAGE-SETUP.md');
    return;
  }
  let row=null, lastErr=null;
  for(let attempt=1; attempt<=5; attempt++){
    try{
      const r = await sbFetch('/rest/v1/schooling_state?id=eq.main&select=data,updated_at');
      if(!r.ok) throw new Error('Supabase state load failed '+r.status+': '+(await r.text()).slice(0,300)+' (did you run supabase-setup.sql?)');
      const rows = await r.json();
      row = Array.isArray(rows) && rows.length ? rows[0] : null;
      lastErr=null; break;
    }catch(e){ lastErr=e; console.log('storage load attempt',attempt,'failed:',e.message);
      if(attempt<5) await new Promise(res=>setTimeout(res, attempt*2000)); }
  }
  if(lastErr) throw lastErr;
  if(row && row.data && typeof row.data==='object'){
    db = row.data;
    normalizeDb();
    writeLocalCache(JSON.stringify(db,null,1));
    console.log('Durable storage loaded from Supabase:', Object.keys(db.users||{}).length, 'users,',
      (db.lessons||[]).length, 'lessons, saved at', row.updated_at||'(unknown)');
    save();
  } else {
    normalizeDb();
    await uploadLocalFiles();
    await pushRemoteState(JSON.stringify(db));
    console.log('Durable storage seeded in Supabase from local data:', Object.keys(db.users||{}).length, 'users');
  }
}

const ADMIN_PASSWORD_ENV = process.env.ADMIN_PASSWORD || '';
// Fallback admin credential: salted scrypt hash only (env ADMIN_PASSWORD overrides).
const EMBEDDED_ADMIN_HASH = '36502df26657eb37efb26295415eaf4d:9afaa614f73466f5e5abbb6396083cf75f67a956df9812b5bb19e1428f45b36f0cc60bba19d6c3c6b58a081a65ae76f505c44e0fba5fa2882b8233045c6c6f8c';
const SECRET = process.env.TOKEN_SECRET || (SB_KEY?crypto.createHash('sha256').update('schooling-token:'+SB_KEY).digest('hex'):crypto.randomBytes(32).toString('hex')); // never derive from source/password
function checkAdminPassword(pw){ pw=String(pw||''); if(!pw||pw.length>128) return false;
  if(ADMIN_PASSWORD_ENV){ const a=Buffer.from(pw),b=Buffer.from(ADMIN_PASSWORD_ENV);
    return a.length===b.length&&crypto.timingSafeEqual(a,b); }
  return checkPw(pw, EMBEDDED_ADMIN_HASH); }
const ADMIN_EMAIL = process.env.ADMIN_EMAIL || '';

const b64u = b => Buffer.from(b).toString('base64url');
function sign(payload){ const now=Date.now();
  const life=payload.admin?30*60e3:90*864e5;
  const p=b64u(JSON.stringify({...payload, iat:now, exp:now+life}));
  const s=crypto.createHmac('sha256',SECRET).update(p).digest('base64url'); return p+'.'+s; }
function verify(tok){ if(!tok) return null; const [p,s]=String(tok).split('.'); if(!p||!s) return null;
  const exp=crypto.createHmac('sha256',SECRET).update(p).digest('base64url');
  if (s.length!==exp.length || !crypto.timingSafeEqual(Buffer.from(s),Buffer.from(exp))) return null;
  try{ const o=JSON.parse(Buffer.from(p,'base64url'));
    const now=Date.now(); if(!o.exp||o.exp<=now) return null;
    const iat=o.iat||(o.exp-365*864e5); // legacy tokens: infer issue time
    const maxAge=o.admin?30*60e3:90*864e5;
    return (now-iat<=maxAge)?o:null; }catch(e){return null;} }
function hashPw(pw){ pw=String(pw||'').slice(0,128); const salt=crypto.randomBytes(16).toString('hex');
  return salt+':'+crypto.scryptSync(pw,salt,64).toString('hex'); }
function checkPw(pw,stored){ pw=String(pw||''); if(!pw||pw.length>128) return false;
  const [salt,h]=String(stored||'').split(':'); if(!salt||!h||!/^[0-9a-f]+$/i.test(h)) return false;
  const c=crypto.scryptSync(pw,salt,64).toString('hex');
  return c.length===h.length && crypto.timingSafeEqual(Buffer.from(c),Buffer.from(h)); }

// ---- email notify: SMTP if configured, else log + queue file ----
function notify(subject, text){
  const line = `[${new Date().toISOString()}] ${subject} :: ${text}\n`;
  try{ fs.appendFileSync(path.join(DATA_DIR,'mail-queue.log'), line); }catch(e){ console.log('notify log failed',e.message); }
  console.log('NOTIFY:', subject, '-', text);
  if (!hasMailProvider() || !ADMIN_EMAIL) return;
  sendMailTo(ADMIN_EMAIL, subject, text).catch(e=>console.log('notify mail failed:', e.message));
}
function schoolingMailHtml(title,bodyHtml){
  return `<!DOCTYPE html><html><body style="margin:0;padding:0;background:#f4f6f8;font-family:Arial,Helvetica,sans-serif">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f4f6f8;padding:28px 12px"><tr><td align="center">
  <table width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#ffffff;border-radius:20px;overflow:hidden;box-shadow:0 6px 24px rgba(18,40,75,.16)">
    <tr><td style="background:linear-gradient(145deg,#12284b,#1d3a66);padding:30px 24px;text-align:center">
      <div style="font-size:52px;line-height:1">🎓</div>
      <div style="font-family:'Segoe Script','Comic Sans MS',cursive;font-size:44px;font-weight:700;color:#ffffff;line-height:1.15">School<span style="color:#ffc857">ing</span></div>
      <div style="font-size:10px;font-weight:700;letter-spacing:3px;color:#c8d6e5;margin-top:6px">LEARN &bull; GROW &bull; SUCCEED</div>
    </td></tr>
    <tr><td style="padding:30px 34px 8px;text-align:center">
      <h1 style="margin:0 0 14px;font-size:24px;color:#12284b">${title}</h1>
      ${bodyHtml}
    </td></tr>
    <tr><td style="padding:18px 34px 28px;text-align:center;color:#7a8a96;font-size:12px;line-height:1.6">
      Schooling &mdash; Learn &bull; Grow &bull; Succeed<br>
      এই মেইলটি তুমি Schooling অ্যাপে অ্যাকাউন্ট খোলার কারণে পাঠানো হয়েছে।<br>
      If you did not create this account, please ignore this email.
    </td></tr>
  </table></td></tr></table></body></html>`;
}
function verifyMailHtml(name,code){
  const nm=String(name||'Student').replace(/[<>&"]/g,'');
  return schoolingMailHtml('Verify Your Gmail',`
    <p style="font-size:16px;color:#333;line-height:1.7;margin:0 0 8px">আসসালামু আলাইকুম <b>${nm}</b>,<br>
    Schooling-এ স্বাগতম! তোমার অ্যাকাউন্ট চালু করতে নিচের কোডটি অ্যাপে বসাও।</p>
    <p style="font-size:14px;color:#555;line-height:1.6;margin:0">Welcome to Schooling! Enter this code in the app to activate your account.</p>
    <div style="margin:24px auto;padding:18px 10px;max-width:340px;background:#12284b;border-radius:16px">
      <div style="font-size:42px;font-weight:800;letter-spacing:10px;color:#ffc857">${code}</div>
    </div>
    <p style="font-size:14px;color:#b00020;font-weight:700;margin:0 0 10px">কোডটি ১০ মিনিটের মধ্যে ব্যবহার করো।<br>
    <span style="color:#555;font-weight:400">This code expires in 10 minutes. Do not share it with anyone.</span></p>`);
}
function welcomeMailHtml(name){
  const nm=String(name||'Student').replace(/[<>&"]/g,'');
  return schoolingMailHtml('Welcome to Schooling! 🎉',`
    <p style="font-size:16px;color:#333;line-height:1.7;margin:0 0 8px">অভিনন্দন <b>${nm}</b>! 🎓<br>
    তোমার Gmail যাচাই সম্পন্ন হয়েছে, এখন তুমি Schooling অ্যাপে লগইন করে কোর্স দেখতে পারো।</p>
    <p style="font-size:14px;color:#555;line-height:1.7;margin:0 0 14px">
    Congratulations! Your Gmail is verified and your account is active.<br>
    Login to the Schooling app, choose your course, and start learning.</p>
    <div style="margin:18px auto;padding:16px;max-width:380px;background:#eef5fa;border-radius:14px;color:#12284b;font-size:15px;line-height:1.7">
      📚 ভিডিও ক্লাস &nbsp;•&nbsp; 📝 নোট &nbsp;•&nbsp; 💬 Help চ্যাট</div>
    <p style="font-size:14px;color:#333;margin:0">শুভকামনা রইলো!<br><b>— Teacher, Schooling</b></p>`);
}

function escHtml(x){return String(x==null?'':x).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));}
function noticeMailHtml(title,message){return schoolingMailHtml(escHtml(title),
 `<p style="font-size:16px;color:#333;line-height:1.8;margin:0 0 14px;text-align:left;white-space:pre-wrap">${escHtml(message)}</p>
  <p style="font-size:14px;color:#555;line-height:1.7;margin:0">Open the Schooling app and tap the bell icon to read this notice.<br><b>— Teacher, Schooling</b></p>`);}
function pubNotice(n,email){return {id:n.id,title:n.title,message:n.message,createdAt:n.createdAt,
  read:(n.readBy||[]).includes(email)};}
async function emailNoticeToAll(notice){
  const emails=Object.keys(db.users||{}).filter(e=>/@gmail\.com$/i.test(e));
  notice.emailTotal=emails.length; notice.emailSent=0; notice.emailFailed=0; save();
  if(!hasMailProvider()){notice.emailFailed=emails.length;save();return;}
  for(let i=0;i<emails.length;i+=5){
    await Promise.all(emails.slice(i,i+5).map(async em=>{
      try{await sendMailTo(em,'Schooling: '+notice.title,
        notice.title+'\n\n'+notice.message+'\n\nOpen the Schooling app and tap the bell icon to read this notice.\n— Teacher, Schooling',
        noticeMailHtml(notice.title,notice.message)); notice.emailSent++;}
      catch(e){notice.emailFailed++; console.log('notice mail failed',em,e.message);}
    })); save();
  }
}
async function sendBrevo(to,subject,text,html){
  const r=await fetch('https://api.brevo.com/v3/smtp/email',{method:'POST',
    signal:AbortSignal.timeout(10000),headers:{'api-key':process.env.BREVO_API_KEY,'Content-Type':'application/json',Accept:'application/json'},
    body:JSON.stringify({sender:{name:'Schooling',email:process.env.BREVO_SENDER||'schoolingedu057@gmail.com'},
      to:[{email:to}],subject,textContent:text,...(html?{htmlContent:html}:{})})});
  if(!r.ok) throw new Error('brevo '+r.status+' '+(await r.text()).slice(0,200));
  return true;
}
function hasMailProvider(){ return !!((process.env.MAILJET_API_KEY&&(process.env.MAILJET_SECRET_KEY||process.env.MAILJET_SECRET))||process.env.BREVO_API_KEY||process.env.SMTP_HOST); }
function sendMailTo(to,subject,text,html){
  if(process.env.MAILJET_API_KEY&&(process.env.MAILJET_SECRET_KEY||process.env.MAILJET_SECRET))return(async()=>{const mjFrom=process.env.MAILJET_SENDER||'schoolingedu057@gmail.com';const mjSecret=process.env.MAILJET_SECRET_KEY||process.env.MAILJET_SECRET;const mjAuth=Buffer.from(process.env.MAILJET_API_KEY+':'+mjSecret).toString('base64');const mjRes=await fetch('https://api.mailjet.com/v3.1/send',{method:'POST',signal:AbortSignal.timeout(10000),headers:{'Content-Type':'application/json',Authorization:'Basic '+mjAuth},body:JSON.stringify({Messages:[{From:{Email:mjFrom,Name:'Schooling'},To:[{Email:to}],Subject:subject,TextPart:text||'',HTMLPart:html||text||''}]})});if(!mjRes.ok)throw new Error('Mailjet '+mjRes.status+': '+(await mjRes.text()).slice(0,300));return true;})(); if(process.env.BREVO_API_KEY) return sendBrevo(to,subject,text,html);
  if(!process.env.SMTP_HOST) return Promise.resolve(false);
  return sendSmtpTo(to,subject,text,html).then(()=>true);
}
function sendSmtp(subject, text){ return sendSmtpTo(ADMIN_EMAIL,subject,text); }
function sendSmtpTo(toAddr, subject, text, html){
  return new Promise((resolve,reject)=>{
    const host=process.env.SMTP_HOST, port=+(process.env.SMTP_PORT||587);
    const user=process.env.SMTP_USER||'', pass=process.env.SMTP_PASS||'';
    const from=process.env.SMTP_FROM||user||'rac-study@localhost';
    let sock = port===465 ? tls.connect(port,host) : net.connect(port,host);
    let buf='', step=0;
    const cmds=[`EHLO rac-study`,
      ...(port!==465&&process.env.SMTP_SECURE!=='false'?['STARTTLS','EHLO rac-study']:[]),
      ...(user?['AUTH LOGIN', Buffer.from(user).toString('base64'), Buffer.from(pass).toString('base64')]:[]),
      `MAIL FROM:<${from}>`, `RCPT TO:<${toAddr}>`, 'DATA',
      html?`From: Schooling <${from}>\r\nTo: ${toAddr}\r\nSubject: ${subject}\r\nMIME-Version: 1.0\r\nContent-Type: multipart/alternative; boundary="schooling-boundary"\r\n\r\n--schooling-boundary\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${text}\r\n--schooling-boundary\r\nContent-Type: text/html; charset=utf-8\r\n\r\n${html}\r\n--schooling-boundary--\r\n.`
      :`From: ${from}\r\nTo: ${toAddr}\r\nSubject: ${subject}\r\n\r\n${text}\r\n.`, 'QUIT'];
    sock.setTimeout(15000,()=>{sock.destroy();reject(new Error('smtp timeout'));});
    sock.on('error',reject);
    sock.on('data',d=>{ buf+=d;
      if(!/\r\n$/.test(buf)) return;
      const code=parseInt(buf.slice(0,3)); const resp=buf; buf='';
      if(code>=400) { sock.destroy(); return reject(new Error('smtp '+resp.trim())); }
      if(step>=cmds.length){ sock.end(); return resolve(); }
      const cmd=cmds[step++];
      if(cmd==='STARTTLS'){ sock.write('STARTTLS\r\n');
        sock.once('data',()=>{ const s2=tls.connect({socket:sock,servername:host});
          sock.removeAllListeners('data'); sock=s2; attach(); sendNext(); }); return; }
      sock.write(cmd+'\r\n');
    });
    function attach(){ /* re-bind data handler on upgraded socket */
      sock.on('data',d=>{ buf+=d; if(!/\r\n$/.test(buf)) return;
        const code=parseInt(buf.slice(0,3)); buf='';
        if(code>=400){sock.destroy();return reject(new Error('smtp '+code));}
        sendNext(); }); }
    function sendNext(){ if(step>=cmds.length){sock.end();return resolve();}
      sock.write(cmds[step++]+'\r\n'); }
  });
}

// ---- http helpers ----
const ALLOWED_ORIGINS=new Set(['https://appassets.androidplatform.net',
  'https://schooling-lw92.onrender.com','https://waliurrahm194984.github.io','http://localhost:3000','http://127.0.0.1:3000']);
function secHeaders(req){
  const h={'X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY',
    'Referrer-Policy':'no-referrer','Permissions-Policy':'camera=(),microphone=(self),geolocation=()',
    'Cross-Origin-Resource-Policy':'cross-origin',
    'Strict-Transport-Security':'max-age=31536000; includeSubDomains'};
  const origin=req&&req.headers&&req.headers.origin;
  if(origin&&ALLOWED_ORIGINS.has(origin)){
    h['Access-Control-Allow-Origin']=origin; h['Vary']='Origin';
    h['Access-Control-Allow-Headers']='Content-Type,Authorization,X-Device-Id,X-Legacy-Device-Id,X-Device-Name';
    h['Access-Control-Allow-Methods']='GET,POST,PUT,DELETE,OPTIONS';
    h['Access-Control-Max-Age']='600';
  }
  return h;
}
function send(res, code, obj){ const b=JSON.stringify(obj);
  res.writeHead(code,{'Content-Type':'application/json',...secHeaders(res._req),
    'Cache-Control':'no-store, no-cache, must-revalidate, max-age=0','Pragma':'no-cache','Expires':'0'});
  res.end(b); }
// In-memory rate limiter (single Render instance). Keyed by IP + bucket.
const rateBuckets=new Map();
function clientIp(req){
  const xffParts=String((req.headers&&req.headers['x-forwarded-for'])||'').split(',').map(x=>x.trim()).filter(Boolean); const xff=xffParts.length?xffParts[xffParts.length-1]:''; // proxy-appended last hop, not spoofable first
  return xff||(req.socket&&req.socket.remoteAddress)||'unknown';
}
function rateOk(req,bucket,limit,windowMs,extra){
  const now=Date.now(), key=bucket+':'+clientIp(req)+(extra?':'+extra:'');
  let arr=(rateBuckets.get(key)||[]).filter(t=>now-t<windowMs);
  if(arr.length>=limit){ rateBuckets.set(key,arr); return false; }
  arr.push(now); rateBuckets.set(key,arr);
  if(rateBuckets.size>5000){ for(const [k,v] of rateBuckets) if(!v.length||now-v[v.length-1]>3600e3) rateBuckets.delete(k); }
  return true;
}
// ---- website analytics helpers ----
const dhakaDateKey=(d=new Date())=>{try{return new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Dhaka',year:'numeric',month:'2-digit',day:'2-digit'}).format(d);}catch(e){return d.toISOString().slice(0,10);}};
const analyticsBot=req=>/bot|crawler|spider|slurp|headless|lighthouse|pingdom|uptimerobot|facebookexternalhit|whatsapp|telegrambot|preview/i.test(String((req.headers&&req.headers['user-agent'])||''));
function analyticsSource(req,claimed){
  const origin=String((req.headers&&req.headers.origin)||'');
  const ref=String((req.headers&&req.headers.referer)||'');
  if(origin.includes('github.io')||ref.includes('github.io')||claimed==='github')return 'github';
  if(origin.includes('onrender.com')||ref.includes('onrender.com')||claimed==='render')return 'render';
  return 'other';
}
function analyticsVisitorHash(req,visitorId){
  const id=/^[A-Za-z0-9-]{8,80}$/.test(String(visitorId||''))?String(visitorId):'';
  const raw=id?('anon:'+id):('net:'+clientIp(req)+'|'+String((req.headers&&req.headers['user-agent'])||'').slice(0,200));
  return crypto.createHash('sha256').update('schooling-analytics-v1:'+raw).digest('hex').slice(0,32);
}
function analyticsDay(key){
  const an=db.analytics;
  if(!an.days[key])an.days[key]={views:0,downloads:0,visitors:{},sources:{render:{views:0,downloads:0},github:{views:0,downloads:0},other:{views:0,downloads:0}}};
  return an.days[key];
}
function recordWebsiteView(req,visitorId,claimedSource){
  if(analyticsBot(req))return false;
  if(!rateOk(req,'websiteview',60,60000))return false;
  const an=db.analytics,now=Date.now(),key=dhakaDateKey(),day=analyticsDay(key);
  const hash=analyticsVisitorHash(req,visitorId),src=analyticsSource(req,claimedSource);
  let v=an.visitors[hash];
  if(!v){v={firstAt:new Date(now).toISOString(),lastAt:null,lastViewAt:0,views:0};an.visitors[hash]=v;}
  day.visitors[hash]=1;
  // One counted view per visitor per 5 minutes (client also pings once/session),
  // so refresh spam cannot inflate the count. Unique visitor still recorded.
  if(now-(v.lastViewAt||0)<5*60000){v.lastAt=new Date(now).toISOString();save();return false;}
  v.lastViewAt=now;v.lastAt=new Date(now).toISOString();v.views=(v.views||0)+1;
  an.totalViews++;day.views++;an.sources[src].views++;day.sources[src].views++;
  save();return true;
}
function recordApkDownload(req){
  if(analyticsBot(req))return false;
  if(!rateOk(req,'apkdownload',30,3600e3))return false;
  const an=db.analytics,key=dhakaDateKey(),day=analyticsDay(key),src=analyticsSource(req,'');
  an.totalDownloads++;day.downloads++;an.sources[src].downloads++;day.sources[src].downloads++;
  save();return true;
}
function websiteAnalyticsSummary(){
  const an=db.analytics||{totalViews:0,totalDownloads:0,visitors:{},days:{},sources:{}};
  const days=an.days||{};
  const todayDate=dhakaDateKey(),day=days[todayDate]||{views:0,downloads:0,visitors:{},sources:{}};
  const src=k=>{const t=(an.sources||{})[k]||{},d=(day.sources||{})[k]||{};
    return {views:t.views||0,todayViews:d.views||0,downloads:t.downloads||0,todayDownloads:d.downloads||0};};
  // Daily history by Dhaka date (durable in db.analytics.days). A new
  // Dhaka day automatically starts a new row; old days stay for the
  // weekly/monthly chart. Visitors per period = union of hashed ids.
  const parseKey=k=>{const p=String(k).split('-').map(Number);return Date.UTC(p[0],p[1]-1,p[2]);};
  const keyOf=t=>new Date(t).toISOString().slice(0,10);
  const DAY=86400000,todayT=parseKey(todayDate);
  const dayRow=k=>{const d=days[k]||{};
    return {date:k,views:d.views||0,visitors:Object.keys(d.visitors||{}).length,downloads:d.downloads||0};};
  const rangeAgg=(fromT,toT)=>{let views=0,downloads=0;const vs=new Set();
    for(let t=fromT;t<=toT;t+=DAY){const d=days[keyOf(t)];if(!d)continue;
      views+=d.views||0;downloads+=d.downloads||0;
      Object.keys(d.visitors||{}).forEach(h=>vs.add(h));}
    return {views,visitors:vs.size,downloads};};
  const daily=[];for(let i=29;i>=0;i--)daily.push(dayRow(keyOf(todayT-i*DAY)));
  const dow=(new Date(todayT).getUTCDay()+6)%7; // Monday = 0
  const thisMonday=todayT-dow*DAY,weekly=[];
  for(let i=7;i>=0;i--){const from=thisMonday-i*7*DAY,to=Math.min(from+6*DAY,todayT);
    weekly.push({weekStart:keyOf(from),weekEnd:keyOf(from+6*DAY),...rangeAgg(from,to)});}
  const monthly=[],tp=todayDate.split('-').map(Number);
  for(let i=11;i>=0;i--){const from=Date.UTC(tp[0],tp[1]-1-i,1);
    const to=Math.min(Date.UTC(tp[0],tp[1]-i,0),todayT);
    monthly.push({month:keyOf(from).slice(0,7),...rangeAgg(from,to)});}
  const monthStart=Date.UTC(tp[0],tp[1]-1,1);
  const seenTodayViews=(an.seen&&an.seen.date===todayDate)
    ?Math.min(day.views||0,Math.max(0,parseInt(an.seen.views)||0)):0;
  return {totalViews:an.totalViews||0,todayViews:day.views||0,
    seenTodayViews,unseenTodayViews:Math.max(0,(day.views||0)-seenTodayViews),
    uniqueVisitors:Object.keys(an.visitors||{}).length,
    todayUniqueVisitors:Object.keys(day.visitors||{}).length,
    totalDownloads:an.totalDownloads||0,todayDownloads:day.downloads||0,
    todayDate,resetAt:an.resetAt||null,
    sources:{render:src('render'),github:src('github'),other:src('other')},
    periods:{today:rangeAgg(todayT,todayT),
      last7Days:rangeAgg(todayT-6*DAY,todayT),
      last30Days:rangeAgg(todayT-29*DAY,todayT),
      thisMonth:rangeAgg(monthStart,todayT)},
    daily,weekly,monthly};
}
function parseRange(range,size){
  if(!range||!/^bytes=/.test(range)) return null;
  const spec=range.slice(6).trim();
  if(spec.includes(',')) return 'invalid';
  const [a,b]=spec.split('-',2);
  let start,end;
  if(a===''){ const suffix=parseInt(b,10);
    if(!Number.isFinite(suffix)||suffix<=0) return 'invalid';
    start=Math.max(0,size-suffix); end=size-1;
  } else { start=parseInt(a,10); end=b===''?size-1:parseInt(b,10);
    if(!Number.isFinite(start)||!Number.isFinite(end)||start<0) return 'invalid';
    end=Math.min(end,size-1);
  }
  if(start>=size||end<start) return 'invalid';
  return {start,end};
}
function streamFile(req,res,fp,type,cacheControl){
  const st=fs.statSync(fp);
  const base={...secHeaders(req),'Content-Type':type,'Accept-Ranges':'bytes',
    'Cache-Control':cacheControl||'private, max-age=86400',
    'Content-Disposition':'inline'};
  const range=parseRange(req.headers.range,st.size);
  if(range==='invalid'){
    res.writeHead(416,{...base,'Content-Range':'bytes */'+st.size}); return res.end(); }
  if(range){
    res.writeHead(206,{...base,'Content-Range':`bytes ${range.start}-${range.end}/${st.size}`,
      'Content-Length':range.end-range.start+1});
    return fs.createReadStream(fp,{start:range.start,end:range.end,highWaterMark:262144}).pipe(res);
  }
  res.writeHead(200,{...base,'Content-Length':st.size});
  return fs.createReadStream(fp,{highWaterMark:262144}).pipe(res);
}
function body(req, limit=2*1024*1024){ return new Promise((resolve,reject)=>{
  const ct=String(req.headers['content-type']||'').toLowerCase();
  const badType=!ct.startsWith('application/json'); let tooLarge=false;
  let n=0; const chunks=[];
  req.on('data',c=>{ n+=c.length; if(n>limit){tooLarge=true;chunks.length=0;} else if(!badType) chunks.push(c); });
  req.on('end',()=>{ if(badType) return reject(httpErr(415,'Please send JSON data.'));
    if(tooLarge) return reject(httpErr(413,'Uploaded data is too large.'));
    try{ const v=chunks.length?JSON.parse(Buffer.concat(chunks).toString()):{};
      if(!v||typeof v!=='object'||Array.isArray(v)) return reject(httpErr(400,'Invalid data.'));
      resolve(v); }catch(e){reject(httpErr(400,'Invalid data.'));} });
  req.on('error',reject); }); }
function normalizePhone(v){ let x=String(v||'').replace(/[\s\-()]/g,'');
  if(x.startsWith('+880')) x='0'+x.slice(4);
  else if(x.startsWith('880')) x='0'+x.slice(3);
  return /^01[3-9]\d{8}$/.test(x)?x:null; }
const DISPOSABLE=['tempmail','temp-mail','10minutemail','guerrillamail','mailinator','yopmail','throwaway','fakeinbox','sharklasers','getnada','dispostable','maildrop','trashmail'];
function gmailProblem(em){
  const m=/^([a-z0-9][a-z0-9.]{4,28}[a-z0-9])@gmail\.com$/.exec(em||'');
  if(!m) return 'Enter a valid Gmail address.';
  const local=m[1];
  if(local.includes('..')) return 'Enter a valid Gmail address.';
  if(DISPOSABLE.some(d=>em.includes(d))) return 'Disposable or fake email is not allowed. Use your real Gmail.';
  const flat=local.replace(/\./g,'');
  if(/^(test|fake|asdf|qwerty|abcd|xyz|admin|user|student|demo|sample|unknown|nobody|none|null|example|temp|temporary|random)/.test(flat))
    return 'This looks like a fake Gmail. Use your real Gmail.';
  if(/(.)\1{4,}/.test(flat)||/^(012345|123456|654321|111111|000000)/.test(flat))
    return 'This looks like a fake Gmail. Use your real Gmail.';
  if(!/[a-z]/.test(flat)) return 'This looks like a fake Gmail. Use your real Gmail.';
  return null;
}
function issueVerifyCode(u){
  const code=String(crypto.randomInt(100000,1000000));
  u.verifyCodeHash=crypto.createHash('sha256').update(u.email+':'+code).digest('hex');
  u.verifyExpires=Date.now()+10*60*1000; u.verifyAttempts=0;
  u.verifySentAt=Date.now(); u.verifyResends=(u.verifyResends||0);
  const hasProvider=hasMailProvider();
  const relay=why=>{logActivity('verify',u.email,'Verification code for '+u.email+': '+code+' ('+why+' - relay this code to the student; expires in 10 minutes)');save();};
  if(hasProvider) sendMailTo(u.email,'Schooling verification code: '+code,'আসসালামু আলাইকুম '+((u.profile||{}).name||'')+', তোমার Schooling verification code: '+code+' (10 minutes). Welcome to Schooling! Enter this code in the app to activate your account.',verifyMailHtml((u.profile||{}).name,code))
    .then(ok=>{if(!ok)relay('mail provider not configured');})
    .catch(e=>{console.log('verify mail failed',e.message);relay('mail failed: '+e.message);});
  else relay('mail provider not configured');
  notify('Schooling: verification code', u.email+' verification code sent'+(hasProvider?' (sent by email; if it fails, code is in admin Updates)':' (no mail provider, relay to student)'));
  return code;
}
function issueResetCode(u){
  const code=String(crypto.randomInt(100000,1000000));
  u.resetCodeHash=crypto.createHash('sha256').update('reset:'+u.email+':'+code).digest('hex');
  u.resetExpires=Date.now()+10*60*1000; u.resetAttempts=0; u.resetSentAt=Date.now();
  const hasProvider=hasMailProvider();
  const relay=why=>{logActivity('reset',u.email,'Password reset code for '+u.email+': '+code+' ('+why+' - relay this code to the student; expires in 10 minutes)');save();};
  const html=schoolingMailHtml('Reset Your Password',`<p style="font-size:16px;color:#333;line-height:1.7">তোমার Schooling password reset code:</p><div style="margin:24px auto;padding:18px 10px;max-width:340px;background:#12284b;border-radius:16px"><div style="font-size:42px;font-weight:800;letter-spacing:10px;color:#ffc857">${code}</div></div><p style="color:#b00020;font-weight:700">Code expires in 10 minutes. Do not share it.</p>`);
  if(hasProvider) sendMailTo(u.email,'Schooling password reset code: '+code,'Your Schooling password reset code: '+code+' (10 minutes). Enter it in the app to set a new password.',html)
    .then(ok=>{if(!ok)relay('mail provider not configured');})
    .catch(e=>{console.log('reset mail failed',e.message);relay('mail failed: '+e.message);});
  else relay('mail provider not configured');
  notify('Schooling: password reset code', u.email+' password reset code sent'+(hasProvider?' (sent by email; if it fails, code is in admin Updates)':' (no mail provider, relay to student)'));
  return code;
}
const profileCompletion = u => { const p=u.profile||{};
  const fields=[p.photo,p.name,p.boardRoll,u.email,p.phone,p.parentsName,p.parentsNumber,p.institute,p.semester];
  return Math.round(fields.filter(v=>String(v||'').trim()).length/fields.length*100); };
const pubProfile = u => { const p=u.profile||{};
  return {name:p.name||'', boardRoll:p.boardRoll||'', phone:p.phone||'', institute:p.institute||'',
    semester:p.semester||'', parentsName:p.parentsName||'', parentsNumber:p.parentsNumber||'', hasPhoto:!!p.photo, profileCompletion:profileCompletion(u)}; };
function defaultCover(c){const svg=`<svg xmlns='http://www.w3.org/2000/svg' width='960' height='540'><defs><linearGradient id='g' x1='0' y1='0' x2='1' y2='1'><stop offset='0' stop-color='#12284b'/><stop offset='1' stop-color='#0b6e4f'/></linearGradient></defs><rect width='960' height='540' fill='url(#g)'/><rect x='330' y='70' width='300' height='400' rx='18' fill='#fff'/><rect x='330' y='70' width='34' height='400' fill='#c99700'/><text x='495' y='200' font-size='84' text-anchor='middle'>🎓</text><text x='495' y='295' font-family='Georgia' font-size='46' font-weight='bold' fill='#12284b' text-anchor='middle'>${c.id==='rac'?'RAC':'Schooling'}</text><text x='495' y='350' font-family='sans-serif' font-size='24' fill='#333' text-anchor='middle'>${String(c.name||'Course').replace(/[<>&]/g,'').slice(0,42)}</text><text x='480' y='515' font-family='Georgia' font-size='30' fill='#ffc857' text-anchor='middle'>Schooling</text></svg>`;
  return 'data:image/svg+xml;base64,'+Buffer.from(svg).toString('base64');}
const DEVICE_MSG='This account is already active on another device. Please contact admin.';
const cleanDeviceId = v => { const x=String(v||'').trim();
  return /^[A-Za-z0-9_-]{8,80}$/.test(x)?x:null; };
// Stable device identity (app v5.33+): "sd1_" + SHA-256 of the per-app
// Android ID with an app salt. Survives update and uninstall/reinstall with
// the same signing key, so the same phone is always recognised. Older apps
// sent a random UUID stored in app data, which was lost on uninstall/data
// clear and made the same phone look like another device.
const isStableDeviceId = v => /^sd1_[0-9a-f]{64}$/.test(String(v||''));
const reqDeviceIds=(b,req)=>({
  primary:cleanDeviceId((b&&b.deviceId)||req.headers['x-device-id']),
  legacy:cleanDeviceId((b&&b.legacyDeviceId)||req.headers['x-legacy-device-id'])});
// Device modes (2026-12-24, user-specified):
//  1) Device Reset = ONE-TIME: next correct login (any phone) binds and
//     auto-locks to that phone; old phone then rejected.
//  2) Unlock (All Phones) = PERMANENT multi-phone for premium/staff/team:
//     any phone can login repeatedly, never auto-locks, until admin Locks.
// Legacy deviceUnlocked=true (pre-split) meant one-time next-login, so it
// migrates to deviceResetPending. deviceUnlocked is kept only as a compat
// mirror of permanent multi-unlock for older clients.
function normalizeDeviceMode(u){
  if(!u||typeof u!=='object')return u;
  if(u.deviceMultiUnlock){u.deviceMultiUnlock=true;u.deviceResetPending=false;}
  else if(u.deviceResetPending){u.deviceResetPending=true;u.deviceMultiUnlock=false;}
  else if(u.deviceUnlocked){u.deviceResetPending=true;u.deviceMultiUnlock=false;}
  else {u.deviceResetPending=false;u.deviceMultiUnlock=false;}
  u.deviceUnlocked=!!u.deviceMultiUnlock;
  return u;
}
const deviceModeOf=u=>{normalizeDeviceMode(u);
  return u.deviceMultiUnlock?'multi':(u.deviceResetPending?'reset':(u.deviceId?'locked':'unbound'));};
// Call ONLY after password/code verification, so a wrong password/code can
// never consume a reset, migrate a binding, or change the mode.
// Returns {result:'multi'|'bound'|'migrated'|'matched',tokenDeviceId} or null.
function rememberDevice(u,id,dname){
  if(!Array.isArray(u.knownDeviceIds))u.knownDeviceIds=[];
  [u.deviceId,u.lastDeviceId,id].forEach(x=>{x=cleanDeviceId(x);if(x&&!u.knownDeviceIds.includes(x))u.knownDeviceIds.push(x);});
  u.knownDeviceIds=u.knownDeviceIds.slice(-20);
  if(!Array.isArray(u.knownDeviceNames))u.knownDeviceNames=[];
  [u.deviceName,u.lastDeviceName,dname].forEach(x=>{x=cleanDeviceName(x);if(x&&!u.knownDeviceNames.includes(x))u.knownDeviceNames.push(x);});
  u.knownDeviceNames=u.knownDeviceNames.slice(-10);
}
function bindOrMigrateDevice(u,primary,legacy,dname){
  normalizeDeviceMode(u); rememberDevice(u,null,null);
  const presented=primary||legacy||null;
  if(u.deviceMultiUnlock){
    if(dname)u.lastDeviceName=dname;
    if(presented)u.lastDeviceId=presented;
    rememberDevice(u,presented,dname);
    return {result:'multi',tokenDeviceId:presented||u.deviceId||null};
  }
  if(u.deviceResetPending||!u.deviceId){
    if(presented){const wasReset=!!u.deviceResetPending;u.deviceId=presented;u.deviceResetPending=false;u.deviceMultiUnlock=false;u.deviceUnlocked=false;
      if(dname)u.deviceName=dname;
      if(wasReset){u.knownDeviceIds=[presented];u.knownDeviceNames=dname?[dname]:[];u.lastDeviceId=presented;u.lastDeviceName=dname||u.lastDeviceName;}
      else rememberDevice(u,presented,dname);
      return {result:'bound',tokenDeviceId:presented};}
    return {result:'matched',tokenDeviceId:u.deviceId||null};
  }
  // Any device this account has EVER legitimately used (legacy UUID,
  // stable ID, fallback ID from before an update/reinstall) is the same
  // student's phone history - never falsely reject it. Prefer stable ID.
  const known=new Set([u.deviceId,...(u.knownDeviceIds||[])].filter(Boolean));
  if((primary&&known.has(primary))||(legacy&&known.has(legacy))){
    const chosen=isStableDeviceId(primary)?primary:(primary&&known.has(primary)?primary:u.deviceId);
    u.deviceId=chosen; if(dname)u.deviceName=dname; rememberDevice(u,presented,dname);
    return {result:chosen!==presented&&legacy&&known.has(legacy)?'migrated':'matched',tokenDeviceId:chosen};
  }
  // Same phone after update/reinstall where the ID changed (legacy UUID
  // lost, Android-ID fallback regenerated): correct password/code already
  // verified by caller + device name/model matches a name this account
  // has used before -> recognise and rebind. NOT one-time: reinstalling
  // again must not lock the owner out again (2026-12-25 report). Admin
  // Device Reset / Unlock remain the route for a genuinely new phone
  // with a different name/model.
  const normName=v=>String(v||'').trim().toLowerCase().replace(/\s+/g,' ');
  const coreName=v=>{let x=normName(v).replace(/\s*\(android[^)]*\)\s*$/,'');
    if(x.includes(' - '))x=x.split(' - ').pop().trim(); return x;};
  const boundNames=[u.deviceName,u.lastDeviceName,...(u.knownDeviceNames||[])].filter(Boolean);
  if(presented&&dname&&boundNames.length
     &&boundNames.some(n=>normName(n)===normName(dname)||(coreName(n)&&coreName(n)===coreName(dname)))){
    u.deviceId=presented;u.deviceNameRebindUsed=true;if(dname)u.deviceName=dname;
    u.deviceResetPending=false;u.deviceMultiUnlock=false;u.deviceUnlocked=false;
    rememberDevice(u,presented,dname);
    return {result:'rebound',tokenDeviceId:presented};
  }
  return null;
}
const cleanDeviceName = v => String(v||'').replace(/[<>"']/g,'').trim().slice(0,80);
const reqDeviceName=(b,req)=>cleanDeviceName((b&&b.deviceName)||req.headers['x-device-name']);
const pubEnrollments = u => { const out={};
  db.courses.forEach(c=>{ const e=enrollment(u,c.id);
    out[c.id]={status:e.status,hasProof:!!e.proofFile,proofAt:e.proofAt||null,approvedAt:e.approvedAt||null,paidAmount:typeof e.paidAmount==='number'?e.paidAmount:null,activationCode:e.activationCode||null}; });
  return out; };
const activeCourses=()=>db.courses.filter(c=>!c.deletedAt);
const activeProducts=()=>(db.products||[]).filter(pr=>!pr.deletedAt);
const activeCourse=id=>db.courses.find(c=>c.id===id&&!c.deletedAt);
const isSpecialAccount=u=>!!u&&(db.specialAccounts||[]).some(x=>x.email===String(u.email||'').trim().toLowerCase());
const hasCourseAccess=(u,cid)=>{const c=activeCourse(cid);return !!c&&(isSpecialAccount(u)||(!!c.isFree&&!c.comingSoon)||enrollment(u,cid).status==='approved');};
const coverUrl=c=>c.cover&&String(c.cover).startsWith('data:image/')?('/api/course-cover?id='+encodeURIComponent(c.id)+'&v='+encodeURIComponent(c.updatedAt||c.createdAt||'')):(c.cover||defaultCover(c));
const pubCourse = (c,u,admin) => {const e=u?enrollment(u,c.id):null;const out={id:c.id,deletedAt:c.deletedAt||null,name:c.name,description:c.description||'',isFree:!!c.isFree&&!c.comingSoon,isComingSoon:!!c.comingSoon,comingSoon:!!c.comingSoon,accessType:c.comingSoon?'coming':(c.isFree?'free':'buy'),price:c.price,oldPrice:c.oldPrice||null,department:cleanDepartment(c.department)||(c.id==='rac'?'Mechanical':''),
  semester:(cleanCategory(c.category)==='english'||cleanCategory(c.category)==='general')?null:(cleanSemester(c.semester)||(c.id==='rac'?3:null)),category:cleanCategory(c.category)||(c.id==='rac'?'semester':(cleanSemester(c.semester)?'semester':'general')),segment:(cleanCategory(c.category)==='english'?'english':((cleanSemester(c.semester)||(c.id==='rac'?3:null))||'')),bkash:c.bkash||db.settings.bkashNumber||'',nagad:c.nagad||db.settings.nagadNumber||'',cover:coverUrl(c),createdAt:c.createdAt,updatedAt:c.updatedAt||c.createdAt||null,
  lessonCount:(db.lessons||[]).filter(l=>(l.courseId||'rac')===c.id).length+(db.videos||[]).filter(v=>(v.courseId||'rac')===c.id).length,chapters:(parseInt(c.chapters)>0?parseInt(c.chapters):(c.id==='rac'?10:null)),chapterCount:(parseInt(c.chapters)>0?parseInt(c.chapters):(c.id==='rac'?10:null)),enrollment:e?(isSpecialAccount(u)?{status:'approved',specialAccess:true,hasProof:!!e.proofFile,proofAt:e.proofAt||null,approvedAt:e.approvedAt||null,paidAmount:typeof e.paidAmount==='number'?e.paidAmount:null,activationCode:e.activationCode||null}:{status:e.status,hasProof:!!e.proofFile,proofAt:e.proofAt||null,approvedAt:e.approvedAt||null,paidAmount:typeof e.paidAmount==='number'?e.paidAmount:null,activationCode:e.activationCode||null}):undefined};
  if(admin){out.ownBkash=c.bkash||'';out.ownNagad=c.nagad||'';out.buyers=0;out.proofPending=0;for(const x of Object.values(db.users)){const s=enrollment(x,c.id).status;if(s==='approved')out.buyers++;else if(s==='proof_pending'||s==='code_pending')out.proofPending++;}}
  return out;};
const courseQuery=(list,url)=>{const q=String(url.searchParams.get('q')||'').trim().toLowerCase(),dept=cleanDepartment(url.searchParams.get('department')),sem=cleanSemester(url.searchParams.get('semester')),cat=cleanCategory(url.searchParams.get('category'));
  let out=list;if(dept)out=out.filter(c=>(cleanDepartment(c.department)||(c.id==='rac'?'Mechanical':''))===dept);
  if(sem)out=out.filter(c=>cleanCategory(c.category)!=='english'&&cleanSemester(c.semester)===sem);
  if(cat)out=out.filter(c=>(cleanCategory(c.category)||'general')===cat);
  if(q)out=out.filter(c=>(c.name+' '+(c.department||'')+' '+(c.description||'')).toLowerCase().includes(q));
  const total=out.length,limit=Math.min(200,Math.max(1,parseInt(url.searchParams.get('limit'))||total||1)),offset=Math.max(0,parseInt(url.searchParams.get('offset'))||0);
  return {courses:out.slice(offset,offset+limit),total,offset,limit,hasMore:offset+limit<total,departments:DEPARTMENTS};};
const pubProduct = pr => ({id:pr.id,deletedAt:pr.deletedAt||null,updatedAt:pr.updatedAt||pr.createdAt||null,name:(pr.id==='schooling-genji'?'Schooling Logo Jersey':pr.name),description:(pr.id==='schooling-genji'?'Premium navy jersey with gold trim, gold graduation cap and handwriting Schooling logo on the chest. Size will be confirmed by phone.':(pr.description||'')),price:pr.price,oldPrice:pr.oldPrice||null,
  bkash:pr.bkash||db.settings.bkashNumber||'',nagad:pr.nagad||db.settings.nagadNumber||'',photo:pr.photo||((pr.id==='schooling-jersey'||pr.id==='schooling-genji')?'img/product-jersey.jpg':'img/product-book.jpg'),createdAt:pr.createdAt,
  orders:db.productOrders.filter(o=>o.productId===pr.id).length});
const pubUser = u => { syncLegacy(u); return {email:u.email, createdAt:u.createdAt, status:u.status,
  blocked:!!u.blocked, verified:u.verified!==false, specialAccount:isSpecialAccount(u), hasProof:!!u.proofFile, proofAt:u.proofAt||null, approvedAt:u.approvedAt||null,
  enrollments:pubEnrollments(u),
  deviceId:u.deviceId||null, deviceName:u.deviceName||u.lastDeviceName||'', deviceMode:deviceModeOf(u), deviceResetPending:!!u.deviceResetPending, deviceMultiUnlock:!!u.deviceMultiUnlock, deviceUnlocked:!!u.deviceMultiUnlock, deviceLocked:!u.deviceMultiUnlock&&!u.deviceResetPending&&!!u.deviceId, lastLoginAt:u.lastLoginAt||null, lastDeviceId:u.lastDeviceId||null, lastDeviceName:u.lastDeviceName||u.deviceName||'',
  profile:pubProfile(u)}; };


const pubMsg = m => ({id:m.id,from:m.from,type:m.type||'text',text:m.text||'',
  image:m.image||null,voiceId:m.voiceFile?m.id:null,at:m.at});
const server = http.createServer(async (req,res)=>{
  res._req=req;
  const url = new URL(req.url, 'http://x'); const p = url.pathname;
  if (req.method==='OPTIONS'){
    const origin=req.headers.origin;
    if(origin&&!ALLOWED_ORIGINS.has(origin)){ send(res,403,{error:'Origin not allowed.'}); return; }
    send(res,204,{}); return; }
  if(!['GET','POST','PUT','DELETE','HEAD'].includes(req.method))
    return send(res,405,{error:'Method not allowed.'});
  if(p.startsWith('/api/')&&!rateOk(req,'global',600,60000))
    return send(res,429,{error:'Too many requests. Please wait a minute and try again.'});
  // App control (admin toggles, persisted in durable state): Maintenance
  // blocks student API with 503 + message (app shows maintenance screen;
  // old app versions just show the message). Admin, health and app-status
  // always work so the owner can turn it back off. Slow Mode adds a capped
  // delay to student JSON API only - never to admin or file/video streaming.
  const ac=db.appControl||{};
  const isFilePath=/(-file\/|\/voice\/|lesson-note|suggestion-file|admin\/proof|product-proof)/.test(p);
  if(p.startsWith('/api/')&&p!=='/api/health'&&p!=='/api/app-status'&&p!=='/api/course-cover'&&p!=='/api/public-courses'&&p!=='/api/website-view'&&!p.startsWith('/api/admin/')){
    if(ac.maintenance) return send(res,503,{error:ac.maintenanceMessage||'Schooling is under maintenance. Please try again later.',maintenance:true});
    if(ac.slowMode&&!isFilePath) await new Promise(r=>setTimeout(r,Math.min(5000,Math.max(500,parseInt(ac.slowDelayMs)||2000))));
  }
  try{
    if (p==='/api/app-status') return send(res,200,{maintenance:!!ac.maintenance,
      message:ac.maintenanceMessage||'',slowMode:!!ac.slowMode,slowDelayMs:ac.slowDelayMs||2000});
    if (p==='/api/health') return send(res,200,{ok:true,storage:storageState.mode,durable:DURABLE});
    if (p==='/api/course-cover'&&req.method==='GET'){const c=db.courses.find(x=>x.id===url.searchParams.get('id'));
      const m=c&&String(c.cover||'').match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
      if(!m)return send(res,404,{error:'Cover not found.'});
      const buf=Buffer.from(m[2],'base64');res.writeHead(200,{'Content-Type':m[1],'Content-Length':buf.length,'Cache-Control':'public, max-age=86400, immutable',...secHeaders(req)});return res.end(buf);}
    if (p==='/'||p==='/index.html') { res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'public, max-age=3600',...secHeaders(req)}); return res.end(fs.readFileSync(path.join(__dirname,'website.html'))); }
    if (p==='/googlede0d1aafa62ffd88.html') { res.writeHead(200,{'Content-Type':'text/html; charset=utf-8',...secHeaders(req)}); return res.end('google-site-verification: googlede0d1aafa62ffd88.html'); }
    if (p==='/robots.txt') { res.writeHead(200,{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'public, max-age=86400',...secHeaders(req)}); return res.end('User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /api/\nSitemap: https://schooling-lw92.onrender.com/sitemap.xml\n'); }
    if (p==='/sitemap.xml') { res.writeHead(200,{'Content-Type':'application/xml; charset=utf-8','Cache-Control':'public, max-age=86400',...secHeaders(req)}); return res.end('<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://schooling-lw92.onrender.com/</loc><changefreq>weekly</changefreq><priority>1.0</priority></url></urlset>'); }
    if (p==='/logo.png'||p==='/favicon.ico') { const f=path.join(__dirname,'logo.png'); res.writeHead(200,{'Content-Type':'image/png','Cache-Control':'public, max-age=604800',...secHeaders(req)}); return res.end(fs.readFileSync(f)); }
    if (/^\/icon-(180|192|512)\.png$/.test(p)) { const f=path.join(__dirname,p.slice(1)); if(fs.existsSync(f)){res.writeHead(200,{'Content-Type':'image/png','Cache-Control':'public, max-age=604800',...secHeaders(req)}); return res.end(fs.readFileSync(f));} }
    if (p==='/manifest.webmanifest') { res.writeHead(200,{'Content-Type':'application/manifest+json; charset=utf-8','Cache-Control':'public, max-age=86400',...secHeaders(req)}); return res.end(JSON.stringify({name:'Schooling | স্কুলিং',short_name:'Schooling',description:'Schooling Edu — diploma courses in Bangladesh',start_url:'/',display:'standalone',background_color:'#07163a',theme_color:'#07163a',icons:[{src:'/icon-192.png',sizes:'192x192',type:'image/png',purpose:'any'},{src:'/icon-512.png',sizes:'512x512',type:'image/png',purpose:'any'},{src:'/icon-512.png',sizes:'512x512',type:'image/png',purpose:'maskable'}]})); }
    if (p==='/sw.js') { res.writeHead(200,{'Content-Type':'application/javascript; charset=utf-8','Cache-Control':'no-cache',...secHeaders(req)}); return res.end("self.addEventListener('fetch',function(e){});"); }
    if (p==='/download'||p==='/download/Schooling.apk') {
      const apkUrl=String(process.env.APK_DOWNLOAD_URL||'').trim();
      if(/^https:\/\//.test(apkUrl)){ recordApkDownload(req); res.writeHead(302,{Location:apkUrl,'Cache-Control':'no-store',...secHeaders(req)}); return res.end(); }
      const apkFile=path.join(__dirname,'Schooling.apk');
      if(fs.existsSync(apkFile)){ recordApkDownload(req); const st=fs.statSync(apkFile); res.writeHead(200,{'Content-Type':'application/vnd.android.package-archive','Content-Length':st.size,'Content-Disposition':'attachment; filename="Schooling.apk"','Cache-Control':'no-store',...secHeaders(req)}); return fs.createReadStream(apkFile).pipe(res); }
      res.writeHead(503,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store',...secHeaders(req)});
      return res.end('<h2>Schooling app download is being prepared.</h2><p>Please email <a href="mailto:schoolingedu057@gmail.com">schoolingedu057@gmail.com</a> to get the app.</p>'); }
    if (p==='/api/public-courses' && req.method==='GET') {
      // Public website course list: admin adds/edits a course -> website updates automatically. No payment numbers here.
      return send(res,200,{courses:activeCourses().map(c=>{const o=pubCourse(c,null);delete o.bkash;delete o.nagad;delete o.enrollment;return o;}),social:{facebookUrl:db.settings.facebookUrl||'',youtubeUrl:db.settings.youtubeUrl||'',instagramUrl:db.settings.instagramUrl||''},contactEmail:db.settings.contactEmail||'schoolingedu057@gmail.com',whatsappNumber:db.settings.whatsappNumber||'',website:websiteSettings(),teachers:publicTeachers()}); }
    if (p==='/api/website-view' && req.method==='POST') {
      const origin=String(req.headers.origin||'');
      if(origin&&!ALLOWED_ORIGINS.has(origin)) return send(res,403,{error:'Origin not allowed.'});
      const b=await body(req,4096);
      const counted=recordWebsiteView(req,b.visitorId,String(b.source||'').slice(0,20));
      return send(res,200,{ok:true,counted}); }
    if (p==='/app'||p==='/app/') { res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store',...secHeaders(req),'X-Robots-Tag':'noindex, nofollow','Content-Security-Policy':"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; media-src 'self' blob: data: https:; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"}); return res.end(fs.readFileSync(path.join(__dirname,'webapp.html'))); }
    if (p==='/app-manifest.webmanifest') { res.writeHead(200,{'Content-Type':'application/manifest+json; charset=utf-8','Cache-Control':'public, max-age=86400',...secHeaders(req)}); return res.end(JSON.stringify({name:'Schooling',short_name:'Schooling',description:'Schooling diploma courses',start_url:'/app',scope:'/app',display:'standalone',background_color:'#07163a',theme_color:'#07163a',icons:[{src:'/icon-192.png',sizes:'192x192',type:'image/png',purpose:'any'},{src:'/icon-512.png',sizes:'512x512',type:'image/png',purpose:'any'},{src:'/icon-512.png',sizes:'512x512',type:'image/png',purpose:'maskable'}]})); }
    if (p==='/api/web-auth-config' && req.method==='GET') return send(res,200,{apple:!!(process.env.APPLE_CLIENT_ID&&process.env.APPLE_TEAM_ID&&process.env.APPLE_KEY_ID&&process.env.APPLE_PRIVATE_KEY),gmail:true});
    if (p==='/admin'){ res.writeHead(200,{'Content-Type':'text/html; charset=utf-8',...secHeaders(req),
      'Cache-Control':'no-store, no-cache, must-revalidate','Pragma':'no-cache','Expires':'0','X-Robots-Tag':'noindex, nofollow','Cross-Origin-Opener-Policy':'same-origin','Content-Security-Policy':"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob: data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"});
      return res.end(fs.readFileSync(path.join(__dirname,'admin.html'))); }

    if (p==='/api/signup' && req.method==='POST'){
      if(!rateOk(req,'signup',10,3600e3)) return send(res,429,{error:'Too many sign-up attempts. Please try again later.'});
      const {name,boardRoll,email,phone,semester,institute,parentsName,parentsNumber,password,confirmPassword,rePassword,deviceId,legacyDeviceId,deviceName,platform}=await body(req);
      const em=String(email||'').trim().toLowerCase();
      const nm=String(name||'').trim().slice(0,80);
      const roll=String(boardRoll||'').trim().slice(0,40);
      if(!nm) return send(res,400,{error:'Enter your name.'});
      if(!roll) return send(res,400,{error:'Enter your Board Roll.'});
      const ph=normalizePhone(phone);
      if(!ph) return send(res,400,{error:'Enter a valid mobile number (01XXXXXXXXX).'});
      const confirm=confirmPassword!=null?confirmPassword:rePassword;
      if(confirm!=null && confirm!==password)
        return send(res,400,{error:'Password and Re-Password do not match, please check again.'});
      const gp=gmailProblem(em); if(gp) return send(res,400,{error:gp});
      if(!password||typeof password!=='string'||password.length<6||password.length>128) return send(res,400,{error:'Password must be 6 to 128 characters.'});
      if(semester!==undefined&&semester!==''&&semester!==null&&!cleanSemester(semester)) return send(res,400,{error:'Select your semester (1 to 8).'});
      // One Gmail = one account, even with a different password.
      if(db.users[em]) return send(res,409,{error:'This Gmail already has an account, please login'});
      const dev=(platform==='web')?null:reqDeviceIds({deviceId,legacyDeviceId},req).primary;
      db.users[em]={email:em,passHash:hashPw(password),createdAt:new Date().toISOString(),
        status:'pending',blocked:false,verified:false,verifyResends:0,proofFile:null,enrollments:{rac:{status:'pending',proofFile:null,proofAt:null,approvedAt:null}},deviceId:dev,deviceName:reqDeviceName({deviceName},req),deviceResetPending:false,deviceMultiUnlock:false,deviceUnlocked:false,lastDeviceId:dev,lastDeviceName:reqDeviceName({deviceName},req),
        lastLoginAt:new Date().toISOString(),
        profile:{name:nm,boardRoll:roll,phone:ph,institute:String(institute||'').trim().slice(0,120),semester:(cleanSemester(semester)?String(cleanSemester(semester)):''),parentsName:String(parentsName||'').trim().slice(0,80),parentsNumber:normalizePhone(parentsNumber)||'',photo:''}};
      logActivity('signup',em,nm+' created an account (unverified). Phone: '+ph); issueVerifyCode(db.users[em]); save(); notify('Schooling: new sign up', nm+' ('+em+', '+ph+') created an account, waiting email verification.');
      return send(res,200,{needVerification:true,email:em,user:pubUser(db.users[em]),message:'A 6-digit verification code was sent to your Gmail. Check inbox and Spam, then enter the code to activate your account.'});
    }
    if (p==='/api/verify-email' && req.method==='POST'){
      const {email,code,deviceId,legacyDeviceId,deviceName,platform}=await body(req);
      const em=String(email||'').trim().toLowerCase(); const u=db.users[em];
      if(!u) return send(res,404,{error:'Account not found. Please create an account first.'});
      if(u.blocked) return send(res,401,{error:'Wrong password'});
      if(u.verified!==false) return send(res,200,{verified:true,message:'Already verified. Please login.'});
      if(!u.verifyExpires||Date.now()>u.verifyExpires) return send(res,400,{error:'Code expired. Tap Resend Code to get a new code.'});
      u.verifyAttempts=(u.verifyAttempts||0)+1;
      if(u.verifyAttempts>5){u.verifyExpires=0;save();return send(res,429,{error:'Too many wrong codes. Tap Resend Code.'});}
      const h=crypto.createHash('sha256').update(em+':'+String(code||'').trim()).digest('hex');
      if(h!==u.verifyCodeHash){save();return send(res,400,{error:'Wrong verification code, please check again.'});}
      const ids=reqDeviceIds({deviceId,legacyDeviceId},req);
      const dname=reqDeviceName({deviceName},req);
      // Correct code proven above; now enforce/migrate the one-phone binding.
      const vBind=(platform==='web')?{result:'web',tokenDeviceId:null}:bindOrMigrateDevice(u,ids.primary,ids.legacy,dname);
      if(!vBind)
        return send(res,403,{error:DEVICE_MSG});
      u.verified=true;u.verifyCodeHash=null;u.verifyExpires=0;
      u.lastLoginAt=new Date().toISOString();u.lastDeviceId=vBind.tokenDeviceId||u.deviceId||null;if(dname)u.lastDeviceName=dname;
      logActivity('verify',em,em+' verified Gmail and activated the account.');save();
      if(dname){ try{ await flushSave(); }catch(e){ console.log('device name durable save failed',e.message); } }
      if(hasMailProvider())sendMailTo(em,'Welcome to Schooling! 🎓','অভিনন্দন '+((u.profile||{}).name||'')+'! তোমার Gmail যাচাই সম্পন্ন হয়েছে। Welcome to Schooling - your account is active. Login to the app and start learning. - Teacher',welcomeMailHtml((u.profile||{}).name)).catch(e=>console.log('welcome mail failed',e.message));
      return send(res,200,{verified:true,token:(platform==='web'?sign({email:em,web:true}):sign({email:em,deviceId:vBind.tokenDeviceId||u.deviceId})),user:pubUser(u),
        message:'Gmail verified. Welcome to Schooling!'});
    }
    if (p==='/api/resend-code' && req.method==='POST'){
      const {email}=await body(req);
      const em=String(email||'').trim().toLowerCase(); const u=db.users[em];
      if(!u) return send(res,404,{error:'Account not found. Please create an account first.'});
      if(u.verified!==false) return send(res,200,{message:'Already verified. Please login.'});
      if(u.verifySentAt&&Date.now()-u.verifySentAt<60000)
        return send(res,429,{error:'Please wait 1 minute before resending the code.'});
      if((u.verifyResends||0)>=3&&u.verifySentAt&&Date.now()-u.verifySentAt<3600000)
        return send(res,429,{error:'Resend limit reached. Please try again after 1 hour.'});
      u.verifyResends=(u.verifyResends||0)+1; issueVerifyCode(u); save();
      return send(res,200,{message:'A new 6-digit code was sent to your Gmail.'});
    }
    if (p==='/api/forgot-password' && req.method==='POST'){
      const {email}=await body(req);
      if(!rateOk(req,'forgot',10,3600e3,String(email||'').toLowerCase().slice(0,80)))
        return send(res,429,{error:'Too many requests. Please try again later.'});
      const em=String(email||'').trim().toLowerCase(); const u=db.users[em];
      const msg='If this Gmail has a Schooling account, a 6-digit code was sent to the Gmail. Check inbox and Spam. If it does not arrive, contact admin.';
      if(!u||u.blocked) return send(res,200,{message:msg});
      if(u.resetSentAt&&Date.now()-u.resetSentAt<60000)
        return send(res,429,{error:'Please wait 1 minute before resending the code.'});
      issueResetCode(u); save();
      return send(res,200,{message:msg});
    }
    if (p==='/api/reset-password' && req.method==='POST'){
      const {email,code,newPassword}=await body(req);
      const em=String(email||'').trim().toLowerCase(); const u=db.users[em];
      if(!u||u.blocked) return send(res,401,{error:'Wrong code, please check again.'});
      if(!newPassword||typeof newPassword!=='string'||newPassword.length<6||newPassword.length>128) return send(res,400,{error:'Password must be 6 to 128 characters.'});
      if(!u.resetExpires||Date.now()>u.resetExpires) return send(res,400,{error:'Code expired. Tap Resend Code to get a new code.'});
      u.resetAttempts=(u.resetAttempts||0)+1;
      if(u.resetAttempts>5){u.resetExpires=0;save();return send(res,429,{error:'Too many wrong codes. Tap Resend Code.'});}
      const h=crypto.createHash('sha256').update('reset:'+em+':'+String(code||'').trim()).digest('hex');
      if(h!==u.resetCodeHash){save();return send(res,400,{error:'Wrong code, please check again.'});}
      u.passHash=hashPw(newPassword); u.resetCodeHash=null; u.resetExpires=0;
      // Correct Gmail OTP proves account ownership, so a student stuck on
      // the same phone (old app, changed legacy UUID) can recover with NO
      // re-download: next correct login binds that phone and auto-locks.
      // One-time only; permanent Unlock (multi-phone) is preserved.
      normalizeDeviceMode(u);
      if(!u.deviceMultiUnlock){u.deviceResetPending=true;u.deviceUnlocked=false;u.deviceNameRebindUsed=false;}
      logActivity('reset',em,em+' reset password with OTP code.'+(u.deviceMultiUnlock?' Device stays unlocked for all phones.':' Next login will auto-lock to that phone.')); save();
      return send(res,200,{ok:true,message:'Password changed. Please login with your new password.'});
    }
    if (p==='/api/login' && req.method==='POST'){
      const {email,password,deviceId,legacyDeviceId,deviceName}=await body(req);
      if(!rateOk(req,'login',30,15*60e3,String(email||'').toLowerCase().slice(0,80)))
        return send(res,429,{error:'Too many login attempts. Please wait and try again.'});
      const em=String(email||'').trim().toLowerCase(); const u=db.users[em];
      // Wrong password stays "Wrong password" even for blocked accounts;
      // the blocked message is shown only after the correct password.
      if(!u || !checkPw(password||'', u.passHash))
        return send(res,401,{error:'Wrong password'});
      if(u.blocked)
        return send(res,403,{error:'Your account is blocked. Contact Schooling Management: schoolingedu057@gmail.com'});
      // One account = one device. Bound at signup/first login; admin can reset.
      if(u.verified===false) return send(res,403,{error:'Please verify your Gmail first. Enter the 6-digit code sent to your Gmail.',needVerification:true,email:em});
      const ids=reqDeviceIds({deviceId,legacyDeviceId},req);
      const dname=reqDeviceName({deviceName},req);
      // Password already verified above. Admin Device Reset = allow the NEXT
      // login from a new phone; that login auto-binds (auto-lock) to that
      // phone's stable ID. Same phone after update/reinstall presents the
      // same stable ID (or legacy UUID once, migrated to stable) and is
      // always recognised; any other phone is rejected.
      normalizeDeviceMode(u);
      const wasResetPending=!!u.deviceResetPending;
      const bind=bindOrMigrateDevice(u,ids.primary,ids.legacy,dname);
      const bindResult=bind&&bind.result;
      if(!bindResult){
        notify('Schooling: account sharing blocked', em+' tried to login from another device.');
        return send(res,403,{error:DEVICE_MSG});
      }
      if(wasResetPending&&bindResult==='bound')logActivity('device',em,em+' logged in from a new device'+(dname?' ('+dname+')':'')+' - device auto-locked to this phone.');
      if(bindResult==='multi')logActivity('device',em,em+' logged in'+(dname?' ('+dname+')':'')+' - unlocked account, all phones allowed.');
      if(bindResult==='migrated')logActivity('device',em,em+' same phone recognised after app update - device binding upgraded to stable ID.');
      if(bindResult==='rebound')logActivity('device',em,em+' same phone recognised by exact device name with correct password - device rebound and auto-locked.');
      u.lastLoginAt=new Date().toISOString(); u.lastDeviceId=bind.tokenDeviceId||u.deviceId||null; if(dname)u.lastDeviceName=dname; save();
      // First login device name must be permanent in admin: wait for the
      // durable (Supabase) write before replying when a name was captured.
      if(dname){ try{ await flushSave(); }catch(e){ console.log('device name durable save failed',e.message); } }
      return send(res,200,{token:sign({email:em,deviceId:bind.tokenDeviceId||u.deviceId}), user:pubUser(u)});
    }
    if (p==='/api/web-login' && req.method==='POST'){
      const {email,password}=await body(req);
      if(!rateOk(req,'login',30,15*60e3,String(email||'').toLowerCase().slice(0,80)))
        return send(res,429,{error:'Too many login attempts. Please wait and try again.'});
      const em=String(email||'').trim().toLowerCase(); const u=db.users[em];
      if(!u || !checkPw(password||'', u.passHash)) return send(res,401,{error:'Wrong password'});
      if(u.blocked) return send(res,403,{error:'Your account is blocked. Contact Schooling Management: schoolingedu057@gmail.com'});
      if(u.verified===false) return send(res,403,{error:'Please verify your Gmail first. Enter the 6-digit code sent to your Gmail.',needVerification:true,email:em});
      // Web (iPhone) session is separate: never binds/rebinds the Android
      // one-phone device lock, never consumes Device Reset.
      u.lastWebLoginAt=new Date().toISOString(); save();
      return send(res,200,{token:sign({email:em,web:true}),user:pubUser(u)});
    }
    const auth = verify((req.headers.authorization||'').replace('Bearer ','') || url.searchParams.get('tok'));
    let me = auth && auth.email ? db.users[auth.email] : null;
    // Same phone, pre-migration token: signed token proves the legacy device
    // login, headers present that legacy ID plus the stable ID -> migrate
    // the binding to stable and treat this request as the bound device.
    if(me)normalizeDeviceMode(me);
    if(me && !me.deviceMultiUnlock && !me.deviceResetPending && me.deviceId && auth.deviceId && auth.deviceId!==me.deviceId){
      const hd=cleanDeviceId(req.headers['x-device-id']);
      const hl=cleanDeviceId(req.headers['x-legacy-device-id']);
      if(hd&&hd===me.deviceId&&hl&&hl===auth.deviceId) auth.deviceId=me.deviceId;
    }
    if(me && !me.deviceMultiUnlock && !me.deviceResetPending && me.deviceId && auth.deviceId && auth.deviceId===me.deviceId){
      const hd=cleanDeviceId(req.headers['x-device-id']);
      const hl=cleanDeviceId(req.headers['x-legacy-device-id']);
      if(hl&&hl===me.deviceId&&isStableDeviceId(hd)&&hd!==me.deviceId){
        me.deviceId=hd; me.lastDeviceId=hd; auth.deviceId=hd; save();
      }
    }
    // Token from a device that is no longer the bound device is dead.
    let deviceMismatch=false;
    // Multi-unlock: token from any phone accepted. Reset-pending: old
    // tokens are dead until the next login binds/auto-locks a phone.
    // Locked: token must be from the bound phone.
    if(me && !(auth&&auth.web) && auth.deviceId && (me.deviceResetPending || (!me.deviceMultiUnlock && me.deviceId && auth.deviceId!==me.deviceId))){ deviceMismatch=true; me=null; }
    if(deviceMismatch && p.startsWith('/api/') && !p.startsWith('/api/admin/'))
      return send(res,403,{error:DEVICE_MSG});
    // Device name must show in admin even if the student logged in before
    // device-name existed: app sends X-Device-Name on every API call, so
    // capture it on any authenticated request from the bound phone.
    if(me && !me.blocked && p.startsWith('/api/') && !p.startsWith('/api/admin/')){
      const hn=cleanDeviceName(req.headers['x-device-name']);
      const hd=cleanDeviceId(req.headers['x-device-id']);
      if(hn && hd && ((me.deviceId && hd===me.deviceId && !me.deviceMultiUnlock) || (me.deviceMultiUnlock && auth && hd===auth.deviceId))){
        if(me.lastDeviceName!==hn || me.lastDeviceId!==hd || (!me.deviceMultiUnlock && me.deviceName!==hn)){
          if(!me.deviceMultiUnlock)me.deviceName=hn;
          me.lastDeviceName=hn; me.lastDeviceId=hd;
          save();
        }
      }
    }
    if (p==='/api/me'){ if(!me||me.blocked) return send(res,401,{error:'Wrong password'});
      return send(res,200,{user:pubUser(me),courses:activeCourses().map(c=>pubCourse(c,me))}); }
    if (p==='/api/courses' && req.method==='GET'){
      if(!me||me.blocked) return send(res,401,{error:'Wrong password'});
      const r=courseQuery(activeCourses(),url);return send(res,200,{courses:r.courses.map(c=>pubCourse(c,me)),total:r.total,offset:r.offset,limit:r.limit,hasMore:r.hasMore,departments:r.departments,user:pubUser(me)}); }
    if (p==='/api/profile' && req.method==='GET'){
      if(!me||me.blocked) return send(res,401,{error:'Wrong password'});
      const pr=me.profile||{};
      return send(res,200,{profile:{...pubProfile(me), photo:pr.photo||''}, user:pubUser(me)});
    }
    if (p==='/api/profile' && (req.method==='PUT'||req.method==='POST')){
      if(!me||me.blocked) return send(res,401,{error:'Wrong password'});
      const b=await body(req, 2*1024*1024);
      const clean=(v,n)=>String(v==null?'':v).trim().slice(0,n);
      const photo=typeof b.photo==='string'?b.photo:'';
      if(photo && !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(photo))
        return send(res,400,{error:'Please upload a valid image.'});
      if(photo.length>700000) return send(res,400,{error:'Image is too large, please upload a smaller image.'});
      const phRaw=clean(b.phone,30); const ph=phRaw?normalizePhone(phRaw):'';
      if(phRaw&&!ph) return send(res,400,{error:'Enter a valid mobile number (01XXXXXXXXX).'});
      const oldP={...(me.profile||{})};
      me.profile={name:clean(b.name,80), boardRoll:clean(b.boardRoll,40), phone:ph||'',
        institute:clean(b.institute,120), semester:clean(b.semester,40),
        parentsName:clean(b.parentsName,80), parentsNumber:normalizePhone(b.parentsNumber)||'',
        photo:photo||((me.profile||{}).photo||'')};
      const labels={name:'Name',boardRoll:'Board Roll',phone:'Phone',institute:'Institute',semester:'Semester',parentsName:'Parents Name',parentsNumber:'Parents Number'};
      const changes=Object.keys(labels).filter(k=>(oldP[k]||'')!==(me.profile[k]||''))
        .map(k=>labels[k]+': '+(oldP[k]||'(empty)')+' -> '+(me.profile[k]||'(empty)'));
      if(photo&&photo!==oldP.photo)changes.push('Profile photo changed');
      if(changes.length)logActivity('profile',me.email,((me.profile.name||me.email))+' updated profile - '+changes.join('; '));
      save();
      return send(res,200,{ok:true,profile:{...pubProfile(me),photo:me.profile.photo},user:pubUser(me)});
    }
    if (p==='/api/courses/free-access' && req.method==='POST'){
      if(!me||me.blocked) return send(res,401,{error:'Wrong password'});
      const {courseId}=await body(req);
      const course=activeCourse(courseId||'rac');
      if(!course) return send(res,404,{error:'Course not found.'});
      if(course.comingSoon) return send(res,400,{error:'This course is coming soon.'});
      if(!course.isFree) return send(res,400,{error:'This course is not free.'});
      const e=enrollment(me,course.id);
      if(e.status!=='approved'){ e.status='approved'; e.paidAmount=0; e.approvedAt=new Date().toISOString(); e.freeAccessAt=e.approvedAt;
        logActivity('free',me.email,me.email+' got instant FREE access to '+course.name+'.'); }
      syncLegacy(me); save();
      return send(res,200,{ok:true,free:true,message:'Free course unlocked.',user:pubUser(me),courses:activeCourses().map(c=>pubCourse(c,me))});
    }
    if (p==='/api/proof' && req.method==='POST'){
      if(!me||me.blocked) return send(res,401,{error:'Wrong password'});
      const {image,courseId}=await body(req, 12*1024*1024);
      const course=activeCourse(courseId||'rac');
      if(!course) return send(res,404,{error:'Course not found.'});
      if(course.comingSoon) return send(res,400,{error:'This course is coming soon. Payment is not open yet.'});
      const m=/^data:image\/(jpeg|png|webp);base64,(.+)$/.exec(image||'');
      if(!m||image.length>11*1024*1024) return send(res,400,{error:'Please upload an image under 8MB.'});
      const file=Buffer.from(me.email).toString('base64url')+'-'+course.id+'.'+(m[1]==='jpeg'?'jpg':m[1]);
      await storeFile('proofs',file, Buffer.from(m[2],'base64'));
      const e=enrollment(me,course.id);
      e.proofFile=file; e.proofAt=new Date().toISOString();
      if(e.status!=='approved'){e.status='proof_pending';e.pendingAt=e.proofAt;}
      syncLegacy(me);
      logActivity('proof',me.email,me.email+' sent payment proof for '+course.name+'.'); save(); notify('Schooling: payment proof received', me.email+' sent payment proof for '+course.name+'. Please approve from the admin panel.');
      return send(res,200,{ok:true,user:pubUser(me),courses:activeCourses().map(c=>pubCourse(c,me))});
    }
    if (p==='/api/product-proof' && req.method==='POST'){
      if(!me||me.blocked) return send(res,401,{error:'Wrong password'});
      const {image,productId}=await body(req, 12*1024*1024);
      const product=(db.products||[]).find(x=>x.id===productId&&!x.deletedAt);
      if(!product) return send(res,404,{error:'Product not found.'});
      const m=/^data:image\/(jpeg|png|webp);base64,(.+)$/.exec(image||'');
      if(!m||image.length>11*1024*1024) return send(res,400,{error:'Please upload an image under 8MB.'});
      const oid=crypto.randomBytes(6).toString('hex');
      const file='product-'+oid+'.'+(m[1]==='jpeg'?'jpg':m[1]);
      await storeFile('proofs',file, Buffer.from(m[2],'base64'));
      const order={id:oid,productId:product.id,productName:product.name,price:product.price,email:me.email,
        name:(me.profile||{}).name||'',phone:(me.profile||{}).phone||'',proofFile:file,at:new Date().toISOString(),status:'proof_pending'};
      db.productOrders.unshift(order);
      logActivity('product',me.email,me.email+' sent payment proof for product '+product.name+'.'); save();
      notify('Schooling: product order proof', me.email+' sent payment proof for '+product.name+'. Please check the admin panel.');
      return send(res,200,{ok:true,order:{id:oid,productId:product.id,status:order.status}});
    }
    if (p==='/api/activate' && req.method==='POST'){
      if(!me||me.blocked) return send(res,401,{error:'Wrong password'});
      if(!rateOk(req,'activate',20,3600e3,me.email)) return send(res,429,{error:'Too many code attempts. Please try again later.'});
      const b=await body(req);
      const code=String(b.code||'').trim().toUpperCase();
      if(!code) return send(res,400,{error:'Please enter your activation code'});
      const rec=db.activationCodes.find(c=>c.code===code);
      if(!rec) return send(res,404,{error:'Invalid activation code, please check again.'});
      // Course-specific code: only works in the course it was generated for.
      // Entered in another course it is rejected and NOT consumed.
      if(b.courseId && String(b.courseId)!==String(rec.courseId)){
        const right=db.courses.find(c=>c.id===rec.courseId);
        return send(res,400,{error:'This code is only for '+(right?right.name:'another course')+'. Please enter it in that course.'});}
      // One code = one account only.
      if(rec.usedBy && rec.usedBy!==me.email)
        return send(res,409,{error:'This activation code has already been used by another account.'});
      const course=activeCourse(rec.courseId);
      if(!course) return send(res,404,{error:'Course not found.'});
      if(course.comingSoon) return send(res,400,{error:'This course is coming soon. Codes will work after launch.'});
      const e=enrollment(me,rec.courseId);
      if(!rec.usedBy){ rec.usedBy=me.email; rec.usedAt=new Date().toISOString(); logActivity('code',me.email,me.email+' redeemed an activation code for '+(db.courses.find(c=>c.id===rec.courseId)||{}).name+'.'); }
      e.activationCode=code;
      if(e.status==='approved'){ rec.status='approved'; rec.approvedAt=rec.approvedAt||new Date().toISOString(); }
      else { rec.status='used'; e.status='code_pending'; e.pendingAt=rec.usedAt||new Date().toISOString(); }
      syncLegacy(me); save();
      notify('Schooling: activation code used', me.email+' used an activation code for '+course.name+'. Pending your approval in the admin panel.');
      return send(res,200,{ok:true,pending:e.status!=='approved',
        message:e.status==='approved'?'Course unlocked.':'Activation code accepted. Pending approval - this course will unlock after Teacher approves.',
        user:pubUser(me),courses:activeCourses().map(c=>pubCourse(c,me))});
    }

    // ---- Notices (Teacher announcements) ----
    if (p==='/api/notices' && req.method==='GET'){
      if(!me||me.blocked) return send(res,401,{error:'Wrong password'});
      const list=(db.notices||[]).filter(n=>!(n.deletedBy||[]).includes(me.email)).slice(0,100).map(n=>pubNotice(n,me.email));
      return send(res,200,{notices:list,unread:list.filter(n=>!n.read).length});
    }
    if (p==='/api/notices/read' && req.method==='POST'){
      if(!me||me.blocked) return send(res,401,{error:'Wrong password'});
      const b=await body(req); const ids=Array.isArray(b.ids)?b.ids:null;
      (db.notices||[]).forEach(n=>{ if(!Array.isArray(n.deletedBy))n.deletedBy=[];
        if(!(n.deletedBy||[]).includes(me.email)&&(!ids||ids.includes(n.id))&&!n.readBy.includes(me.email)) n.readBy.push(me.email); });
      save(); const unread=(db.notices||[]).filter(n=>!(n.deletedBy||[]).includes(me.email)&&!n.readBy.includes(me.email)).length;
      return send(res,200,{ok:true,unread});
    }
    if (p==='/api/notices/delete' && req.method==='POST'){
      if(!me||me.blocked) return send(res,401,{error:'Wrong password'});
      const b=await body(req); const ids=Array.isArray(b.ids)?b.ids:(b.id?[b.id]:[]);
      if(!ids.length) return send(res,400,{error:'Notice not found.'});
      let found=false;
      (db.notices||[]).forEach(n=>{ if(ids.includes(n.id)){ found=true;
        if(!Array.isArray(n.deletedBy))n.deletedBy=[];
        if(!n.deletedBy.includes(me.email)) n.deletedBy.push(me.email);
        if(!n.readBy.includes(me.email)) n.readBy.push(me.email); } });
      if(!found) return send(res,404,{error:'Notice not found.'});
      save(); const unread=(db.notices||[]).filter(n=>!(n.deletedBy||[]).includes(me.email)&&!n.readBy.includes(me.email)).length;
      return send(res,200,{ok:true,unread});
    }
    // ---- Help chat: one thread per student account ----
    if (p==='/api/help/unread' && req.method==='GET'){
      if(!me||me.blocked) return send(res,401,{error:'Wrong password'});
      return send(res,200,{unread:db.messages.filter(m=>m.email===me.email&&m.from==='admin'&&!m.readByStudent).length});
    }
    if (p==='/api/help' && req.method==='GET'){
      if(!me||me.blocked) return send(res,401,{error:'Wrong password'});
      const msgs=db.messages.filter(m=>m.email===me.email);
      msgs.forEach(m=>{ if(m.from==='admin') m.readByStudent=true; }); save();
      return send(res,200,{messages:msgs.map(pubMsg),unread:0});
    }
    if (p==='/api/help' && req.method==='POST'){
      if(!me||me.blocked) return send(res,401,{error:'Wrong password'});
      const b=await body(req, 4*1024*1024);
      const text=String(b.text||'').trim().slice(0,2000);
      const image=typeof b.image==='string'?b.image:'';
      if(image && !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(image))
        return send(res,400,{error:'Please upload a valid image.'});
      if(image.length>900000) return send(res,400,{error:'Image is too large, please upload a smaller image.'});
      if(!text && !image) return send(res,400,{error:'Please write a message.'});
      // Students: text + photo only. Voice is admin-only.
      const m={id:crypto.randomBytes(6).toString('hex'),email:me.email,from:'student',
        type:image?'image':'text',text,image:image||null,
        at:new Date().toISOString(),readByAdmin:false,readByStudent:true};
      db.messages.push(m); logActivity('help',me.email,((me.profile||{}).name||me.email)+(image?' sent a Help photo.':' sent a Help message: '+text.slice(0,200))); save();
      const nm=(me.profile||{}).name||me.email;
      notify('Schooling: new Help message', nm+' ('+me.email+', '+((me.profile||{}).phone||'')+') '+(image?'sent a photo.':'wrote: '+text.slice(0,300)));
      return send(res,200,{ok:true,message:pubMsg(m)});
    }
    if (p.startsWith('/api/help/voice/') && req.method==='GET'){
      const id=p.split('/').pop();
      const m=db.messages.find(x=>x.id===id&&x.voiceFile);
      const isAdminTok=auth&&auth.admin;
      if(!m||(!isAdminTok&&(!me||me.blocked||m.email!==me.email)))
        return send(res,403,{error:'locked'});
      const fp=await ensureFile('voice',m.voiceFile);
      if(!fp) return send(res,404,{error:'Voice message not found.'});
      const type=m.voiceFile.endsWith('.mp3')?'audio/mpeg':m.voiceFile.endsWith('.ogg')?'audio/ogg':
        m.voiceFile.endsWith('.m4a')?'audio/mp4':'audio/webm';
      return streamFile(req,res,fp,type,'private, max-age=3600');
    }

    if (p==='/api/home' && req.method==='GET'){
      if(!me||me.blocked) return send(res,401,{error:'Wrong password'});
      const hv=k=>db.home[k+'VideoFile']?('/api/promo-file/'+k):(db.home[k+'VideoUrl']||'');
      return send(res,200,{teachers:db.teachers,
        home:{servicesVideo:hv('services'),buyVideo:hv('buy'),liveClass:db.home.liveClass,liveClasses:db.home.liveClasses||{}},
        courses:activeCourses().map(c=>pubCourse(c,me)),products:activeProducts().map(pubProduct),user:pubUser(me),
        settings:{whatsappNumber:db.settings.whatsappNumber||'',contactEmail:db.settings.contactEmail||'schoolingedu057@gmail.com',bkashNumber:db.settings.bkashNumber||'',nagadNumber:db.settings.nagadNumber||''}}); }
    if (p.startsWith('/api/promo-file/')){
      if(!me||me.blocked) return send(res,403,{error:'locked'});
      const key=p.split('/').pop(); const file=db.home[key+'VideoFile'];
      if(!file) return send(res,404,{error:'not found'});
      const fp=await ensureFile('promo',file); if(!fp) return send(res,404,{error:'not found'});
      const type=file.endsWith('.webm')?'video/webm':'video/mp4';
      return streamFile(req,res,fp,type,'private, max-age=300'); }
    if (p==='/api/settings' && req.method==='GET'){
      if(!me||me.blocked) return send(res,401,{error:'Wrong password'});
      return send(res,200,{settings:{whatsappNumber:db.settings.whatsappNumber||'',contactEmail:db.settings.contactEmail||'schoolingedu057@gmail.com',bkashNumber:db.settings.bkashNumber||'',nagadNumber:db.settings.nagadNumber||''}});
    }
    if (p==='/api/videos' && req.method==='GET'){
      if(!me||me.blocked) return send(res,401,{error:'Wrong password'});
      const cid=url.searchParams.get('courseId')||'rac';
      if(!hasCourseAccess(me,cid)) return send(res,403,{error:'Course is not unlocked yet.'});
      return send(res,200,{videos:db.videos.filter(v=>(v.courseId||'rac')===cid)
        .map(v=>({id:v.id,title:v.title,chapter:+v.chapter||1,courseId:v.courseId||'rac',url:v.url||('/api/video-file/'+v.id),createdAt:v.createdAt}))});
    }
    if (p.startsWith('/api/video-file/')){
      const v=db.videos.find(x=>x.id===p.split('/').pop());
      if(!me||me.blocked||!v||!hasCourseAccess(me,v.courseId||'rac')) return send(res,403,{error:'locked'});
      if(!v||!v.file) return send(res,404,{error:'not found'});
      const fp=await ensureFile('videos',v.file); if(!fp) return send(res,404,{error:'not found'});
      const type=v.file.endsWith('.webm')?'video/webm':'video/mp4';
      return streamFile(req,res,fp,type);
    }
    if (p==='/api/lessons' && req.method==='GET'){
      if(!me||me.blocked) return send(res,401,{error:'Wrong password'});
      const cid=url.searchParams.get('courseId')||'rac';
      if(!hasCourseAccess(me,cid)) return send(res,403,{error:'Course is not unlocked yet.'});
      return send(res,200,{lessons:db.lessons.filter(l=>(l.courseId||'rac')===cid)
        .map(l=>({id:l.id,title:l.title,chapter:l.chapter,courseId:l.courseId||'rac',
          url:l.url||(l.file?'/api/lesson-video/'+l.id:''),
          notePages:(l.noteFiles||[]).length,notePdf:!!l.notePdf,createdAt:l.createdAt}))});
    }
    if (p.startsWith('/api/lesson-video/')||p.startsWith('/api/lesson-note/')){
      const parts=p.split('/'); const l=db.lessons.find(x=>x.id===parts[3]);
      if(!me||me.blocked||!l||!hasCourseAccess(me,l.courseId||'rac')) return send(res,403,{error:'locked'});
      let file,type;
      if(p.startsWith('/api/lesson-video/')){file=l.file;type=file&&file.endsWith('.webm')?'video/webm':'video/mp4';}
      else if(parts[4]==='pdf'){file=l.notePdf;type='application/pdf';}
      else{file=(l.noteFiles||[])[parseInt(parts[4])];type=file&&file.endsWith('.png')?'image/png':'image/jpeg';}
      if(!file) return send(res,404,{error:'not found'});
      const fp=await ensureFile('lessons',file); if(!fp) return send(res,404,{error:'not found'});
      return streamFile(req,res,fp,type,type.startsWith('video')?'private, max-age=86400':'private, no-store');
    }
    if (p==='/api/suggestions' && req.method==='GET'){
      if(!me||me.blocked) return send(res,401,{error:'Wrong password'});
      return send(res,200,{suggestions:[...db.suggestions].sort((a,b)=>String(b.createdAt).localeCompare(String(a.createdAt)))
        .map(x=>({id:x.id,title:x.title,subject:x.subject||'',examDate:x.examDate||'',createdAt:x.createdAt}))});
    }
    if (p.startsWith('/api/suggestion-file/') && req.method==='GET'){
      const id=p.split('/')[3]; const x=db.suggestions.find(v=>v.id===id);
      if(!me||me.blocked||!x||!x.file) return send(res,403,{error:'locked'});
      const fp=await ensureFile('suggestions',x.file); if(!fp) return send(res,404,{error:'not found'});
      return streamFile(req,res,fp,'application/pdf','private, no-store');
    }
    // ---- admin ----
    if (p==='/api/admin/login' && req.method==='POST'){
      if(!rateOk(req,'adminlogin',10,15*60e3)) return send(res,429,{error:'Too many attempts. Please wait and try again.'});
      const {password}=await body(req);
      if(!checkAdminPassword(password)) return send(res,401,{error:'Wrong password'});
      return send(res,200,{token:sign({admin:true}),expiresInSec:1800});
    }
    const isAdmin = auth && auth.admin;
    if (p.startsWith('/api/admin/')){
      if(!isAdmin) return send(res,401,{error:'Admin login required'});
      if (p==='/api/admin/summary' && req.method==='GET'){
        const users=Object.values(db.users||{});
        const takaResetMs=db.takaResetAt?Date.parse(db.takaResetAt):0;
        const afterReset=t=>!takaResetMs||(t&&Date.parse(t)>takaResetMs);
        const courseRows=(db.courses||[]).map(c=>{
          const es=users.map(u=>enrollment(u,c.id));
          const approved=es.filter(e=>e.status==='approved').length;
          const pending=es.filter(e=>['proof_pending','code_pending'].includes(e.status)).length;
          const pendingAfterReset=es.filter(e=>['proof_pending','code_pending'].includes(e.status)&&afterReset(e.pendingAt||e.proofAt)).length;
          return {id:c.id,name:c.name,isFree:!!c.isFree&&!c.comingSoon,isComingSoon:!!c.comingSoon,accessType:c.comingSoon?'coming':(c.isFree?'free':'buy'),price:c.price||0,oldPrice:c.oldPrice||null,semester:c.semester||null,category:c.category||'general',deleted:!!c.deletedAt,
            buyers:approved,pending,estimatedTaka:es.filter(e=>e.status==='approved'&&afterReset(e.approvedAt)).reduce((a,e)=>a+(typeof e.paidAmount==='number'?e.paidAmount:(c.price||0)),0),pendingTaka:(c.isFree||c.comingSoon)?0:pendingAfterReset*(c.price||0)};});
        const buyers=new Set(),approvedStudents=new Set();
        let approvedEnrollments=0,pendingEnrollments=0;
        users.forEach(u=>{(db.courses||[]).forEach(c=>{const s=enrollment(u,c.id).status;
          if(s==='approved'){approvedEnrollments++;buyers.add(u.email);approvedStudents.add(u.email);}
          if(['proof_pending','code_pending'].includes(s))pendingEnrollments++;});});
        const orders=db.productOrders||[];
        const courseTaka=courseRows.reduce((a,c)=>a+c.estimatedTaka,0);
        const productTaka=orders.filter(o=>afterReset(o.at)&&!['proof_pending','rejected','pending'].includes(o.status)).reduce((a,o)=>a+(o.price||0),0);
        return send(res,200,{summary:{
          totalAccounts:users.length,
          verified:users.filter(u=>u.verified!==false).length,
          unverified:users.filter(u=>u.verified===false).length,
          buyers:buyers.size,approved:approvedStudents.size,approvedEnrollments,
          pending:pendingEnrollments,
          pendingStudents:users.filter(u=>Object.values(u.enrollments||{}).some(e=>['proof_pending','code_pending'].includes(e.status))).length,
          didNotBuy:users.filter(u=>!u.blocked&&u.verified!==false&&!Object.values(u.enrollments||{}).some(e=>['approved','proof_pending','code_pending'].includes(e.status))).length,
          blocked:users.filter(u=>u.blocked).length,
          activeCourses:(db.courses||[]).filter(c=>!c.deletedAt).length,
          totalCourses:(db.courses||[]).length,
          activeProducts:(db.products||[]).filter(x=>!x.deletedAt).length,
          productOrders:orders.length,
          courseTaka,productTaka,totalTaka:courseTaka+productTaka,
          pendingTaka:courseRows.reduce((a,c)=>a+c.pendingTaka,0),takaResetAt:db.takaResetAt||null,website:websiteAnalyticsSummary(),
          courses:courseRows}});}
      if (p==='/api/admin/website-analytics' && req.method==='GET')
        return send(res,200,{website:websiteAnalyticsSummary()});
      if (p==='/api/admin/website-analytics/seen' && req.method==='POST'){
        const b=await body(req).catch(()=>({}));
        // Admin opened Website Views: mark the views he actually saw as
        // seen. The client sends the today-count from the snapshot it
        // displayed, so a view arriving after that snapshot stays unseen
        // and the badge then shows only that new count. No/invalid count
        // = mark everything up to now as seen. Never moves backwards.
        const todayDate=dhakaDateKey();
        const todayViews=(db.analytics.days[todayDate]||{}).views||0;
        let seenViews=todayViews;
        if(b&&b.date===todayDate&&Number.isFinite(parseInt(b.views)))
          seenViews=Math.min(todayViews,Math.max(0,parseInt(b.views)));
        const prev=(db.analytics.seen&&db.analytics.seen.date===todayDate)
          ?Math.max(0,parseInt(db.analytics.seen.views)||0):0;
        db.analytics.seen={date:todayDate,views:Math.max(prev,seenViews)};
        try{ await flushSave(); }
        catch(e){ return send(res,500,{error:'Seen mark could not be saved permanently. Please try again.'}); }
        return send(res,200,{ok:true,website:websiteAnalyticsSummary()}); }
      if (p==='/api/admin/website-analytics/reset' && req.method==='POST'){
        const b=await body(req);
        if(!b||b.confirm!==true) return send(res,400,{error:'Please confirm Website Views reset.'});
        // New start: views/visitors/downloads + daily history back to 0.
        // Students, courses and orders are NOT touched.
        db.analytics={totalViews:0,totalDownloads:0,visitors:{},days:{},
          sources:{render:{views:0,downloads:0},github:{views:0,downloads:0},other:{views:0,downloads:0}},
          seen:{date:null,views:0},
          resetAt:new Date().toISOString()};
        logActivity('website-analytics-reset','admin','Website Views / visitors / APK downloads reset to 0. Counting started again; students and courses were NOT deleted.');
        try{ await flushSave(); }
        catch(e){ return send(res,500,{error:'Reset could not be saved permanently. Please try again.'}); }
        return send(res,200,{ok:true,resetAt:db.analytics.resetAt,website:websiteAnalyticsSummary()}); }
      if (p==='/api/admin/taka-reset' && req.method==='POST'){
        const b=await body(req);
        if(!b||b.confirm!==true) return send(res,400,{error:'Please confirm Taka Hisab reset.'});
        db.takaResetAt=new Date().toISOString();
        logActivity('taka-reset','admin','Taka Hisab reset to 0. Students, courses, access and orders were NOT deleted; only taka counting restarted.');
        save(); return send(res,200,{ok:true,takaResetAt:db.takaResetAt}); }
      if (p==='/api/admin/activity' && req.method==='GET'){
        const all=db.activity||[];
        const dhakaKey=d=>{try{return new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Dhaka',year:'numeric',month:'2-digit',day:'2-digit'}).format(d);}catch(e){return d.toISOString().slice(0,10);}};
        const todayDate=dhakaKey(new Date());
        const todayCount=all.filter(a=>{const d=new Date(a.at);return !isNaN(d)&&dhakaKey(d)===todayDate;}).length;
        const seenSeq=Math.max(0,parseInt(db.activitySeenSeq)||0);
        const unseenCount=all.filter(a=>(parseInt(a.seq)||0)>seenSeq).length;
        const latestSeq=all.reduce((m,a)=>Math.max(m,parseInt(a.seq)||0),0);
        return send(res,200,{activity:all.slice(0,200),todayCount,totalCount:all.length,todayDate,unseenCount,seenSeq,latestSeq});}
      if (p==='/api/admin/activity/seen' && req.method==='POST'){
        const b=await body(req).catch(()=>({}));
        // Admin opened Updates: mark the snapshot he saw as seen. Client
        // sends latestSeq it displayed, so an update arriving after that
        // snapshot stays unseen (badge 1,2...). Never moves backwards.
        const latestSeq=(db.activity||[]).reduce((m,a)=>Math.max(m,parseInt(a.seq)||0),0);
        let seenSeq=latestSeq;
        if(b&&Number.isFinite(parseInt(b.seq)))seenSeq=Math.min(latestSeq,Math.max(0,parseInt(b.seq)));
        db.activitySeenSeq=Math.max(Math.max(0,parseInt(db.activitySeenSeq)||0),seenSeq);
        try{ await flushSave(); }
        catch(e){ return send(res,500,{error:'Seen mark could not be saved permanently. Please try again.'}); }
        const unseenCount=(db.activity||[]).filter(a=>(parseInt(a.seq)||0)>db.activitySeenSeq).length;
        return send(res,200,{ok:true,unseenCount,seenSeq:db.activitySeenSeq,latestSeq}); }
      if (p==='/api/admin/activity/clear' && req.method==='POST'){
        db.activity=[]; db.activitySeenSeq=Math.max(0,parseInt(db.activitySeq)||0); save(); return send(res,200,{ok:true,activity:[],unseenCount:0});}
      if (p.startsWith('/api/admin/activity/') && req.method==='DELETE'){
        const id=decodeURIComponent(p.slice('/api/admin/activity/'.length));
        db.activity=(db.activity||[]).filter(a=>a.id!==id); save();
        return send(res,200,{ok:true});}

      if (p==='/api/admin/notices' && req.method==='GET')
        return send(res,200,{notices:(db.notices||[]).slice(0,100).map(n=>({id:n.id,title:n.title,message:n.message,
          createdAt:n.createdAt,readCount:(n.readBy||[]).length,emailTotal:n.emailTotal||0,
          emailSent:n.emailSent||0,emailFailed:n.emailFailed||0}))});
      if (p==='/api/admin/notices' && req.method==='POST'){
        const b=await body(req);
        const title=String(b.title||'').trim().slice(0,160);
        const message=String(b.message||'').trim().slice(0,3000);
        if(!title||!message) return send(res,400,{error:'Write a notice title and message.'});
        const notice={id:crypto.randomBytes(8).toString('hex'),title,message,
          createdAt:new Date().toISOString(),readBy:[],deletedBy:[],emailTotal:0,emailSent:0,emailFailed:0};
        db.notices.unshift(notice); if(db.notices.length>200)db.notices.length=200;
        logActivity('notice','admin','Teacher sent notice: '+title);
        save();
        emailNoticeToAll(notice).catch(e=>console.log('notice email batch failed',e.message));
        return send(res,200,{ok:true,notice:{id:notice.id,title,message,createdAt:notice.createdAt},
          emailTotal:Object.keys(db.users||{}).length,
          message:'Notice sent to all students in the app. Announcement email is sending to all registered Gmails.'});
      }
      if (p==='/api/admin/notices/delete' && req.method==='POST'){
        const b=await body(req);
        db.notices=(db.notices||[]).filter(n=>n.id!==b.id); save();
        return send(res,200,{ok:true});
      }
      if (p==='/api/admin/settings' && req.method==='GET')
        return send(res,200,{settings:db.settings});
      if (p==='/api/admin/settings' && req.method==='POST'){
        const b=await body(req);
        let waRaw=String(b.whatsappNumber===undefined?(db.settings.whatsappNumber||''):b.whatsappNumber).trim(),num='';
        if(/^(https?:\/\/|www\.|wa\.me\/|api\.whatsapp\.com\/|whatsapp\.com\/)/i.test(waRaw)){
          let u;try{u=new URL(/^https?:\/\//i.test(waRaw)?waRaw:'https://'+waRaw);}catch(e){return send(res,400,{error:'Enter a valid WhatsApp number or wa.me link.'});}
          const host=u.hostname.toLowerCase().replace(/^www\./,'');
          if(host==='wa.me') num=u.pathname.replace(/[^0-9]/g,'');
          else if(host==='api.whatsapp.com'||host==='whatsapp.com') num=String(u.searchParams.get('phone')||'').replace(/[^0-9]/g,'');
          else return send(res,400,{error:'Enter a valid WhatsApp number or wa.me link.'});
          if(!num) return send(res,400,{error:'This WhatsApp link has no phone number. Enter the number or a wa.me/8801XXXXXXXXX link.'});
        } else num=waRaw.replace(/[^0-9]/g,'');
        if(num.startsWith('880')) num='0'+num.slice(3);
        if(num && !/^01[3-9]\d{8}$/.test(num)) return send(res,400,{error:'Enter a valid WhatsApp number (01XXXXXXXXX) or wa.me link.'});
        const email=String(b.contactEmail==null?(db.settings.contactEmail||'') : b.contactEmail).trim().toLowerCase();
        if(email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return send(res,400,{error:'Enter a valid email address.'});
        const cleanPay=v=>{let n=String(v||'').replace(/[^0-9]/g,'');if(n.startsWith('880'))n='0'+n.slice(3);return n;};
        const bk=b.bkashNumber===undefined?(db.settings.bkashNumber||''):cleanPay(b.bkashNumber);
        const ng=b.nagadNumber===undefined?(db.settings.nagadNumber||''):cleanPay(b.nagadNumber);
        if(bk&&!/^01[3-9]\d{8}$/.test(bk)) return send(res,400,{error:'Enter a valid bKash number (01XXXXXXXXX).'});
        if(ng&&!/^01[3-9]\d{8}$/.test(ng)) return send(res,400,{error:'Enter a valid Nagad number (01XXXXXXXXX).'});
        const cleanSocial=(v,hosts,label)=>{if(v===undefined)return null;const u=String(v||'').trim();if(!u)return '';let x;try{x=new URL(u);}catch(e){return {error:'Enter a valid '+label+' link.'};}if(x.protocol!=='https:'||!hosts.some(h=>x.hostname===h||x.hostname.endsWith('.'+h)))return {error:'Enter a valid '+label+' link (https://...).'};return x.href.slice(0,500);};
        const fb=cleanSocial(b.facebookUrl,['facebook.com','fb.com'],'Facebook');
        const yt=cleanSocial(b.youtubeUrl,['youtube.com','youtu.be'],'YouTube');
        const ig=cleanSocial(b.instagramUrl,['instagram.com'],'Instagram');
        for(const v of [fb,yt,ig]) if(v&&v.error) return send(res,400,{error:v.error});
        const cleanWeb=(v,cur,max)=>v===undefined?(cur||''):String(v||'').trim().slice(0,max);
        db.settings.whatsappNumber=num; db.settings.contactEmail=email; db.settings.bkashNumber=bk; db.settings.nagadNumber=ng;
        if(fb!==null)db.settings.facebookUrl=fb; if(yt!==null)db.settings.youtubeUrl=yt; if(ig!==null)db.settings.instagramUrl=ig;
        db.settings.websiteBannerTitle=cleanWeb(b.websiteBannerTitle,db.settings.websiteBannerTitle,120);
        db.settings.websiteBannerSubtitle=cleanWeb(b.websiteBannerSubtitle,db.settings.websiteBannerSubtitle,300);
        db.settings.websiteServicesText=cleanWeb(b.websiteServicesText,db.settings.websiteServicesText,600);
        db.settings.websitePlayStoreText=cleanWeb(b.websitePlayStoreText,db.settings.websitePlayStoreText,300);
        try{await flushSave();}catch(e){return send(res,500,{error:'Settings could not be saved permanently. Please try again.'});}
        logActivity('settings','admin','Contact / website settings updated.');
        return send(res,200,{settings:db.settings,website:websiteSettings()});
      }
      if (p==='/api/admin/app-control' && req.method==='GET')
        return send(res,200,{appControl:db.appControl});
      if (p==='/api/admin/app-control' && req.method==='POST'){
        const b=await body(req);
        if(b.maintenance!==undefined) db.appControl.maintenance=!!b.maintenance;
        if(b.maintenanceMessage!==undefined)
          db.appControl.maintenanceMessage=String(b.maintenanceMessage||'').trim().slice(0,300)
            ||'Schooling is under maintenance. Please try again later.';
        if(b.slowMode!==undefined) db.appControl.slowMode=!!b.slowMode;
        if(b.slowDelayMs!==undefined)
          db.appControl.slowDelayMs=Math.min(5000,Math.max(500,parseInt(b.slowDelayMs)||2000));
        db.appControl.updatedAt=new Date().toISOString();
        logActivity('app-control','admin','Maintenance '+(db.appControl.maintenance?'ON':'OFF')
          +', Slow Mode '+(db.appControl.slowMode?('ON ('+db.appControl.slowDelayMs+'ms)'):'OFF')+'.');
        save(); return send(res,200,{appControl:db.appControl});
      }
      if (p==='/api/admin/special-accounts' && req.method==='GET'){
        const list=(db.specialAccounts||[]).map(x=>{const u=db.users[x.email];
          return {email:x.email,addedAt:x.addedAt||null,accountExists:!!u,
            name:u?((u.profile||{}).name||''):'' ,verified:u?u.verified!==false:null,
            blocked:u?!!u.blocked:false};});
        return send(res,200,{specialAccounts:list}); }
      if (p==='/api/admin/special-accounts' && req.method==='POST'){
        const b=await body(req);
        const em=String(b.email||'').trim().toLowerCase();
        if(!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(em))
          return send(res,400,{error:'Enter a valid email address.'});
        if(b.remove){
          const before=(db.specialAccounts||[]).length;
          db.specialAccounts=(db.specialAccounts||[]).filter(x=>x.email!==em);
          if(db.specialAccounts.length!==before){
            logActivity('special-account','admin','Special Account removed: '+em+'. All-course access and screenshot/record/share permission are OFF for this email.');
            save(); }
        } else if(!(db.specialAccounts||[]).some(x=>x.email===em)){
          db.specialAccounts.push({email:em,addedAt:new Date().toISOString()});
          logActivity('special-account','admin','Special Account added: '+em+'. This email can open all courses and use screenshot/record/share in the app.');
          save(); }
        const list=(db.specialAccounts||[]).map(x=>{const u=db.users[x.email];
          return {email:x.email,addedAt:x.addedAt||null,accountExists:!!u,
            name:u?((u.profile||{}).name||''):'' ,verified:u?u.verified!==false:null,
            blocked:u?!!u.blocked:false};});
        return send(res,200,{ok:true,specialAccounts:list}); }
      if (p==='/api/admin/users'){
        const users=Object.values(db.users).map(u=>{
            const x=pubUser(u); x.profile.photo=(u.profile||{}).photo||''; return x; })
          .sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
        const counts={all:users.length,
          notBought:users.filter(u=>!u.blocked&&u.status==='pending'&&!u.hasProof).length,
          proofPending:users.filter(u=>!u.blocked&&['proof_pending','code_pending'].includes(u.status)).length,
          approved:users.filter(u=>!u.blocked&&u.status==='approved').length,
          blocked:users.filter(u=>u.blocked).length};
        return send(res,200,{users,counts,courses:db.courses.map(c=>pubCourse(c,null,true))}); }
      if (p==='/api/admin/courses' && req.method==='GET'){
        const r=courseQuery(db.courses,url);return send(res,200,{courses:r.courses.map(c=>pubCourse(c,null,true)),total:r.total,hasMore:r.hasMore,departments:r.departments});}
      if (p==='/api/admin/courses' && req.method==='POST'){
        const b=await body(req,4*1024*1024);
        const name=String(b.name||'').trim().slice(0,160);
        const cover=typeof b.cover==='string'?b.cover:'';
        if(cover&&!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(cover)) return send(res,400,{error:'Please upload a valid cover image.'});
        if(cover.length>2500000) return send(res,400,{error:'Cover image is too large.'});
        const price=Math.max(0,parseInt(b.price)||0);
        const accessType=b.accessType===undefined?undefined:String(b.accessType).toLowerCase();
        const comingSoon=b.comingSoon!==undefined?!!b.comingSoon:(b.isComingSoon!==undefined?!!b.isComingSoon:(accessType===undefined?undefined:(accessType==='coming'||accessType==='comingsoon'||accessType==='coming-soon')));
        const isFree=comingSoon?false:(b.isFree===undefined?(accessType===undefined?undefined:(accessType==='free')):!!b.isFree);
        let semester=b.semester===undefined?undefined:cleanSemester(b.semester);
        let category=b.category===undefined?undefined:cleanCategory(b.category);
        if(b.segment!==undefined){ const seg=String(b.segment||'').toLowerCase();
          if(seg==='english'){category='english';semester=null;}
          else if(seg===''){category='general';semester=null;}
          else if(cleanSemester(seg)){category='semester';semester=cleanSemester(seg);}
          else return send(res,400,{error:'Segment must be Semester 1-8 or English.'}); }
        if(category==='english'||category==='general') semester=null;
        if(category==='semester'&&!semester&&b.semester!==undefined) return send(res,400,{error:'Semester must be between 1 and 8.'});
        if(b.semester!==undefined&&b.semester!==''&&b.semester!==null&&!semester&&category!=='english'&&category!=='general') return send(res,400,{error:'Semester must be between 1 and 8.'});
        const oldPrice=b.oldPrice?Math.max(0,parseInt(b.oldPrice)||0):null;
        const department=b.department===undefined?undefined:cleanDepartment(b.department);
        const chapters=b.chapters===undefined||b.chapters===''||b.chapters===null?undefined:Math.min(100,Math.max(1,parseInt(b.chapters)||0));
        if(b.chapters!==undefined&&b.chapters!==''&&b.chapters!==null&&!chapters) return send(res,400,{error:'Chapters must be a number between 1 and 100.'});
        if(b.department!==undefined&&b.department!==''&&!department) return send(res,400,{error:'Choose a valid department.'});
        if(!name) return send(res,400,{error:'Enter the course name.'});
        if(b.id){ const c=db.courses.find(x=>x.id===b.id);
          if(!c) return send(res,404,{error:'Course not found.'});
          Object.assign(c,{updatedAt:new Date().toISOString(),comingSoon:comingSoon===undefined?!!c.comingSoon:comingSoon,isFree:(comingSoon===undefined?!!c.comingSoon:comingSoon)?false:(isFree===undefined?!!c.isFree:isFree),name,description:String(b.description==null?(c.description||''):b.description).slice(0,4000),price:b.price===undefined?(c.price||0):price,oldPrice:b.oldPrice===undefined?(c.oldPrice||null):oldPrice,semester:semester===undefined?(c.category==='english'||c.category==='general'?null:(cleanSemester(c.semester)||(c.id==='rac'?3:null))):semester,category:category===undefined?(cleanCategory(c.category)||(c.id==='rac'?'semester':'general')):category,department:department===undefined?(cleanDepartment(c.department)||(c.id==='rac'?'Mechanical':'')):department,chapters:chapters===undefined?(c.chapters||(c.id==='rac'?10:null)):chapters,bkash:b.bkash===undefined?(c.bkash||''):String(b.bkash||'').slice(0,60),nagad:b.nagad===undefined?(c.nagad||''):String(b.nagad||'').slice(0,60),cover:cover||c.cover||''});
          save(); return send(res,200,{course:pubCourse(c,null,true)}); }
        // Idempotent launch: double tap / retry never creates 2-3 copies.
        const reqId=String(b.clientRequestId||'').slice(0,80);
        if(reqId){const prev=db.courses.find(x=>x.clientRequestId===reqId);
          if(prev) return send(res,200,{course:pubCourse(prev,null,true),duplicate:true});}
        const segKey=(category||(semester?'semester':'general'))+':'+(semester||'');
        const dup=db.courses.find(x=>!x.deletedAt
          &&String(x.name||'').trim().toLowerCase()===name.trim().toLowerCase()
          &&((x.category||'general')+':'+(x.semester||''))===segKey
          &&(cleanDepartment(x.department)||'')===(department||''));
        if(dup) return send(res,200,{course:pubCourse(dup,null,true),duplicate:true,
          message:'This course is already launched in this segment - duplicate was not created.'});
        const c={id:'c'+crypto.randomBytes(5).toString('hex'),name,description:String(b.description||'').slice(0,4000),comingSoon:!!comingSoon,isFree:comingSoon?false:!!isFree,price,oldPrice,semester:semester||null,category:category||(semester?'semester':'general'),
          department:department||'',chapters:chapters||null,bkash:String(b.bkash||'').slice(0,60),nagad:String(b.nagad||'').slice(0,60),cover:cover||'',clientRequestId:reqId||null,
          createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()};
        db.courses.push(c); save();
        return send(res,200,{course:pubCourse(c,null,true)});
      }
      if (p==='/api/admin/courses/delete' && req.method==='POST'){
        const {id}=await body(req);
        const c=db.courses.find(x=>x.id===id);
        if(!c) return send(res,404,{error:'Course not found.'});
        if(!c.deletedAt){ c.deletedAt=new Date().toISOString(); c.updatedAt=c.deletedAt;
          logActivity('course','admin','Course deleted from app (enrollments kept): '+c.name); try{await flushSave();}catch(e){return send(res,500,{error:'Delete could not be saved permanently. Please try again.'});} }
        return send(res,200,{ok:true,course:pubCourse(c,null,true)});
      }
      if (p==='/api/admin/courses/restore' && req.method==='POST'){
        const {id}=await body(req);
        const c=db.courses.find(x=>x.id===id);
        if(!c) return send(res,404,{error:'Course not found.'});
        c.deletedAt=null; c.updatedAt=new Date().toISOString();
        logActivity('course','admin','Course restored in app: '+c.name); try{await flushSave();}catch(e){return send(res,500,{error:'Restore could not be saved permanently. Please try again.'});}
        return send(res,200,{ok:true,course:pubCourse(c,null,true)});
      }
      if (p==='/api/admin/courses/permanent-delete' && req.method==='POST'){
        const b=await body(req); const id=b&&b.id;
        if(!b||b.confirm!=='DELETE') return send(res,400,{error:'Type DELETE to permanently delete this course.'});
        const i=db.courses.findIndex(x=>x.id===id);
        if(i<0) return send(res,404,{error:'Course not found.'});
        const [c]=db.courses.splice(i,1);
        const goneLessons=(db.lessons||[]).filter(l=>(l.courseId||'rac')===id);
        const goneVideos=(db.videos||[]).filter(v=>(v.courseId||'rac')===id);
        db.lessons=(db.lessons||[]).filter(l=>(l.courseId||'rac')!==id);
        db.videos=(db.videos||[]).filter(v=>(v.courseId||'rac')!==id);
        const codesBefore=(db.activationCodes||[]).length;
        db.activationCodes=(db.activationCodes||[]).filter(x=>x.courseId!==id);
        let enrollmentsRemoved=0; const proofFiles=[];
        Object.values(db.users||{}).forEach(u=>{ const e=u.enrollments&&u.enrollments[id];
          if(e){ enrollmentsRemoved++; if(e.proofFile)proofFiles.push(e.proofFile); delete u.enrollments[id]; }
          if(id==='rac'){ u.status='pending'; u.proofFile=null; u.proofAt=null; u.approvedAt=null; } });
        if(!db.permanentlyDeleted||typeof db.permanentlyDeleted!=='object')db.permanentlyDeleted={courses:[],products:[]};
        if(!Array.isArray(db.permanentlyDeleted.courses))db.permanentlyDeleted.courses=[];
        if(!db.permanentlyDeleted.courses.includes(id))db.permanentlyDeleted.courses.push(id);
        // flush after logActivity below via marker
        logActivity('course','admin','Course PERMANENTLY deleted: '+c.name+' ('+goneLessons.length+' lesson(s), '+goneVideos.length+' class video(s), '+enrollmentsRemoved+' enrollment(s), '+(codesBefore-db.activationCodes.length)+' code(s) removed). This cannot be undone.');
        try{await flushSave();}catch(e){return send(res,500,{error:'Permanent delete could not be saved permanently. Please try again.'});}
        for(const l of goneLessons) for(const f of [l.file,l.notePdf,...(l.noteFiles||[])]) if(f){try{await deleteFile('lessons',f);}catch(e){}}
        for(const v of goneVideos) if(v.file){try{await deleteFile('videos',v.file);}catch(e){}}
        for(const f of proofFiles){try{await deleteFile('proofs',f);}catch(e){}}
        return send(res,200,{ok:true,permanent:true,name:c.name,lessonsRemoved:goneLessons.length,videosRemoved:goneVideos.length,enrollmentsRemoved,codesRemoved:codesBefore-db.activationCodes.length});
      }
      if (p==='/api/admin/proof'){
        const u=db.users[url.searchParams.get('email')||''];
        const cid=url.searchParams.get('courseId')||'rac';
        const e=u?enrollment(u,cid):null;
        if(!u||!e.proofFile) return send(res,404,{error:'No proof found'});
        const fp=await ensureFile('proofs',e.proofFile);
        if(!fp) return send(res,404,{error:'No proof found'});
        return streamFile(req,res,fp,e.proofFile.endsWith('.png')?'image/png':e.proofFile.endsWith('.webp')?'image/webp':'image/jpeg','private, no-store');
      }
      if (p==='/api/admin/action' && req.method==='POST'){
        const bAct=await body(req); const email=String(bAct.email||'').trim().toLowerCase(),action=bAct.action,courseId=bAct.courseId; const u=db.users[email];
        if(!u) return send(res,404,{error:'User not found'});
        const cid=courseId||'rac';
        // Device/block/reset actions must work even if that course was
        // deleted - only approve/reject need a real course.
        if((action==='approve'||action==='reject')&&!db.courses.find(c=>c.id===cid)) return send(res,404,{error:'Course not found.'});
        const e=enrollment(u,cid);
        if(action==='approve'){const course=db.courses.find(c=>c.id===cid);const wasApproved=e.status==='approved';if(typeof e.paidAmount!=='number')e.paidAmount=course?(course.isFree?0:(course.price||0)):0;e.status='approved';if(!wasApproved||!e.approvedAt)e.approvedAt=new Date().toISOString();
          db.activationCodes.forEach(c=>{if(c.usedBy===email&&c.courseId===cid){c.status='approved';c.approvedAt=e.approvedAt;}});}
        else if(action==='reject'){e.status='rejected';}
        else if(action==='block'){u.blocked=true;}
        else if(action==='unblock'){u.blocked=false;}
        else if(action==='resetAccount'||action==='resetStudent'){
          // ACCOUNT RESET (option 2): revoke ALL course access + clear
          // pending proof/code ONLY. Device lock is NOT touched, and this
          // does not wipe/reset the student's phone (impossible from here).
          // Account, profile, password and chat are kept.
          Object.keys(u.enrollments||{}).forEach(k=>{u.enrollments[k]={status:'pending',proofFile:null,proofAt:null,approvedAt:null,paidAmount:null,activationCode:null,pendingAt:null};});
          u.enrollments=u.enrollments||{}; u.enrollments.rac={status:'pending',proofFile:null,proofAt:null,approvedAt:null,paidAmount:null,activationCode:null,pendingAt:null};
          db.activationCodes.forEach(c=>{if(c.usedBy===email){c.status='used';c.approvedAt=null;}});
          logActivity('reset','admin','Account reset by admin: '+email+' - all course access and pending removed. Device lock unchanged.');
        }
        else if(action==='resetDevice'){
          // 1. DEVICE RESET (one-time): next correct login from any phone
          // binds + auto-locks to that phone; old phone then rejected.
          // Clears permanent unlock. Course access kept; phone not wiped.
          u.deviceResetPending=true; u.deviceMultiUnlock=false; u.deviceUnlocked=false; u.deviceNameRebindUsed=false; u.knownDeviceIds=[]; u.knownDeviceNames=[];
          logActivity('device','admin','Device reset for '+email+' - next login from a new phone will auto-lock permanently to that phone. Course access kept.');}
        else if(action==='unlockDevice'){
          // 2. UNLOCK (ALL PHONES, permanent): premium/staff/team account
          // can login on any phone repeatedly; never auto-locks until Lock.
          u.deviceMultiUnlock=true; u.deviceResetPending=false; u.deviceUnlocked=true; u.deviceNameRebindUsed=false;
          logActivity('device','admin','Device unlocked for '+email+' - all phones allowed until admin locks it.');}
        else if(action==='lockDevice'){
          const target=u.lastDeviceId||u.deviceId;
          if(!target) return send(res,400,{error:'Student has not logged in from any phone yet. Let them login first, then Lock.'});
          u.deviceId=target; if(u.lastDeviceName)u.deviceName=u.lastDeviceName;
          u.knownDeviceIds=[target]; u.knownDeviceNames=u.deviceName?[u.deviceName]:[];
          u.deviceResetPending=false; u.deviceMultiUnlock=false; u.deviceUnlocked=false;
          logActivity('device','admin','Device locked for '+email+' to the latest phone.');}
        else return send(res,400,{error:'unknown action'});
        syncLegacy(u); rememberDevice(u,null,null);
        // Durable BEFORE success: admin must never see a button "work"
        // then revert after a restart/sleep.
        try{ await flushSave(); }catch(err){ return send(res,500,{error:'Could not save permanently. Please try again.'}); }
        return send(res,200,{ok:true,action,user:pubUser(u)});
      }
      if (p==='/api/admin/codes' && req.method==='GET')
        return send(res,200,{codes:db.activationCodes.slice().reverse(),settings:db.codeSettings});
      if (p==='/api/admin/codes' && req.method==='POST'){
        const b=await body(req);
        const studentName=String(b.studentName||'').trim().slice(0,80);
        if(!studentName) return send(res,400,{error:'Enter the student name.'});
        const cid=b.courseId||'rac';
        if(!db.courses.find(c=>c.id===cid)) return send(res,404,{error:'Course not found.'});
        const cleanPart=(v,d)=>{const x=String(v==null?d:v).trim().toUpperCase().replace(/[^A-Z0-9]/g,'').slice(0,16);return x||d;};
        const prefix=cleanPart(b.prefix,db.codeSettings.prefix||'RAC');
        const suffix=cleanPart(b.suffix,db.codeSettings.suffix||'WALIUR');
        db.codeSettings={prefix,suffix};
        const CH='ABCDEFGHJKMNPQRSTUVWXYZ23456789';
        let code='';
        do{ let core=''; const rb=crypto.randomBytes(6);
          for(let i=0;i<6;i++) core+=CH[rb[i]%CH.length];
          code=prefix+'-'+core+'-'+suffix;
        }while(db.activationCodes.some(c=>c.code===code)); // a code never repeats
        const rec={code,studentName,courseId:cid,prefix,suffix,createdAt:new Date().toISOString(),
          status:'unused',usedBy:null,usedAt:null,approvedAt:null};
        db.activationCodes.push(rec); save();
        return send(res,200,{code:rec,settings:db.codeSettings});
      }
      if (p==='/api/admin/codes/delete' && req.method==='POST'){
        const {code}=await body(req);
        const i=db.activationCodes.findIndex(c=>c.code===String(code||'').trim().toUpperCase());
        if(i<0) return send(res,404,{error:'Code not found.'});
        if(db.activationCodes[i].status!=='unused')
          return send(res,400,{error:'Only an unused code can be deleted.'});
        db.activationCodes.splice(i,1); save(); return send(res,200,{ok:true});
      }
      if (p==='/api/admin/help' && req.method==='GET'){
        const byEmail={};
        db.messages.forEach(m=>{ if(!byEmail[m.email])byEmail[m.email]=[];
          byEmail[m.email].push(m); });
        const threads=Object.keys(byEmail).map(email=>{
          const msgs=byEmail[email], last=msgs[msgs.length-1], u=db.users[email]||{};
          const pr=u.profile||{};
          return {email,name:pr.name||'',phone:pr.phone||'',boardRoll:pr.boardRoll||'',
            lastMessage:last.type==='image'?'[Photo] '+(last.text||''):last.type==='voice'?'[Voice message]':last.text,lastAt:last.at,lastFrom:last.from,
            unread:msgs.filter(m=>m.from==='student'&&!m.readByAdmin).length,
            studentMessages:msgs.filter(m=>m.from==='student').length,
            adminMessages:msgs.filter(m=>m.from==='admin').length,
            total:msgs.length};
        }).sort((a,b)=>b.lastAt.localeCompare(a.lastAt));
        return send(res,200,{threads,unread:threads.reduce((n,t)=>n+t.unread,0),
          totalStudents:threads.length,
          totalMessages:threads.reduce((n,t)=>n+t.total,0),
          totalStudentMessages:threads.reduce((n,t)=>n+t.studentMessages,0)});
      }
      if (p==='/api/admin/help/thread' && req.method==='GET'){
        const email=String(url.searchParams.get('email')||'').trim().toLowerCase();
        const u=db.users[email];
        if(!u) return send(res,404,{error:'Student not found.'});
        const msgs=db.messages.filter(m=>m.email===email);
        msgs.forEach(m=>{ if(m.from==='student') m.readByAdmin=true; }); save();
        const pr=u.profile||{};
        return send(res,200,{student:{email,name:pr.name||'',phone:pr.phone||'',boardRoll:pr.boardRoll||''},
          messages:msgs.map(pubMsg)});
      }
      if (p==='/api/admin/help/reply' && req.method==='POST'){
        const b=await body(req, 16*1024*1024);
        const email=String(b.email||'').trim().toLowerCase();
        const text=String(b.text||'').trim().slice(0,2000);
        if(!db.users[email]) return send(res,404,{error:'Student not found.'});
        // Admin-only voice message: recorded (webm/ogg) or uploaded audio file.
        let voiceFile=null;
        if(b.voiceData){
          const vm=/^data:audio\/(webm|ogg|mpeg|mp4|x-m4a|wav)(;codecs=[^;,]+)?;base64,(.+)$/.exec(b.voiceData);
          if(!vm) return send(res,400,{error:'Please record or upload a valid audio file.'});
          const ext={'mpeg':'mp3','mp4':'m4a','x-m4a':'m4a'}[vm[1]]||vm[1];
          voiceFile=crypto.randomBytes(6).toString('hex')+'.'+ext;
          const buf=Buffer.from(vm[3],'base64');
          if(buf.length>10*1024*1024) return send(res,400,{error:'Voice message is too large (max 10MB).'});
          await storeFile('voice',voiceFile,buf);
        }
        const image=typeof b.image==='string'?b.image:'';
        if(image && !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(image))
          return send(res,400,{error:'Please upload a valid image.'});
        if(image.length>900000) return send(res,400,{error:'Image is too large, please upload a smaller image.'});
        if(!text && !voiceFile && !image) return send(res,400,{error:'Please write a reply.'});
        const m={id:crypto.randomBytes(6).toString('hex'),email,from:'admin',
          type:voiceFile?'voice':image?'image':'text',text,image:image||null,voiceFile,
          at:new Date().toISOString(),readByAdmin:true,readByStudent:false};
        db.messages.push(m); save();
        return send(res,200,{ok:true,message:pubMsg(m)});
      }

      if (p==='/api/admin/products' && req.method==='GET')
        return send(res,200,{products:db.products.map(pubProduct),orders:db.productOrders});
      if (p==='/api/admin/products' && req.method==='POST'){
        const b=await body(req,4*1024*1024);
        const name=String(b.name||'').trim().slice(0,160);
        if(!name) return send(res,400,{error:'Enter the product name.'});
        const photo=typeof b.photo==='string'?b.photo:'';
        if(photo&&!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(photo)) return send(res,400,{error:'Please upload a valid product photo.'});
        if(photo.length>2500000) return send(res,400,{error:'Product photo is too large.'});
        const data={name,description:String(b.description||'').slice(0,2000),
          price:Math.max(0,parseInt(b.price)||0),oldPrice:b.oldPrice?Math.max(0,parseInt(b.oldPrice)||0):null,
          bkash:String(b.bkash||'').slice(0,60),nagad:String(b.nagad||'').slice(0,60)};
        if(b.id){const pr=db.products.find(x=>x.id===b.id); if(!pr) return send(res,404,{error:'Product not found.'});
          Object.assign(pr,data,{updatedAt:new Date().toISOString()}); if(photo)pr.photo=photo;}
        else db.products.push({id:'p'+crypto.randomBytes(5).toString('hex'),...data,photo:photo||'',createdAt:new Date().toISOString()});
        save(); return send(res,200,{products:db.products.map(pubProduct)}); }
      if (p==='/api/admin/products/delete' && req.method==='POST'){
        const {id}=await body(req); const pr=db.products.find(x=>x.id===id);
        if(!pr) return send(res,404,{error:'Product not found.'});
        if(!pr.deletedAt){ pr.deletedAt=new Date().toISOString(); pr.updatedAt=pr.deletedAt;
          logActivity('product','admin','Product deleted from app (orders kept): '+pr.name); save(); }
        return send(res,200,{ok:true,product:pubProduct(pr)}); }
      if (p==='/api/admin/products/restore' && req.method==='POST'){
        const {id}=await body(req); const pr=db.products.find(x=>x.id===id);
        if(!pr) return send(res,404,{error:'Product not found.'});
        pr.deletedAt=null; pr.updatedAt=new Date().toISOString();
        logActivity('product','admin','Product restored in app: '+pr.name); save();
        return send(res,200,{ok:true,product:pubProduct(pr)}); }
      if (p==='/api/admin/products/permanent-delete' && req.method==='POST'){
        const b=await body(req); const id=b&&b.id;
        if(!b||b.confirm!=='DELETE') return send(res,400,{error:'Type DELETE to permanently delete this product.'});
        const i=(db.products||[]).findIndex(x=>x.id===id);
        if(i<0) return send(res,404,{error:'Product not found.'});
        const [pr]=db.products.splice(i,1);
        const goneOrders=(db.productOrders||[]).filter(o=>o.productId===id);
        db.productOrders=(db.productOrders||[]).filter(o=>o.productId!==id);
        if(!db.permanentlyDeleted||typeof db.permanentlyDeleted!=='object')db.permanentlyDeleted={courses:[],products:[]};
        if(!Array.isArray(db.permanentlyDeleted.products))db.permanentlyDeleted.products=[];
        if(!db.permanentlyDeleted.products.includes(id))db.permanentlyDeleted.products.push(id);
        logActivity('product','admin','Product PERMANENTLY deleted: '+pr.name+' ('+goneOrders.length+' order(s) removed). This cannot be undone.');
        save();
        for(const o of goneOrders) if(o.proofFile){try{await deleteFile('proofs',o.proofFile);}catch(e){}}
        return send(res,200,{ok:true,permanent:true,name:pr.name,ordersRemoved:goneOrders.length}); }
      if (p==='/api/admin/product-proof'){
        const o=db.productOrders.find(x=>x.id===url.searchParams.get('id'));
        if(!o||!o.proofFile) return send(res,404,{error:'No proof found'});
        const fp=await ensureFile('proofs',o.proofFile);
        if(!fp) return send(res,404,{error:'No proof found'});
        return streamFile(req,res,fp,o.proofFile.endsWith('.png')?'image/png':o.proofFile.endsWith('.webp')?'image/webp':'image/jpeg','private, no-store'); }
      if (p==='/api/admin/teachers' && req.method==='GET')
        return send(res,200,{teachers:db.teachers});
      if (p==='/api/admin/teachers' && req.method==='POST'){
        const b=await body(req,4*1024*1024);
        const name=String(b.name||'').trim().slice(0,100);
        if(!name) return send(res,400,{error:'Enter the teacher name.'});
        const photo=typeof b.photo==='string'?b.photo:'';
        if(photo&&!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(photo)) return send(res,400,{error:'Please upload a valid teacher photo.'});
        if(photo.length>1500000) return send(res,400,{error:'Teacher photo is too large.'});
        const data={name,subject:String(b.subject||'').trim().slice(0,120),intro:String(b.intro||'').slice(0,600),studiedAt:String(b.studiedAt||'').slice(0,200),order:Number.isFinite(+b.order)&&+b.order>0?Math.min(999,+b.order):undefined};
        if(b.id){const t=db.teachers.find(x=>x.id===b.id); if(!t) return send(res,404,{error:'Teacher not found.'});
          Object.assign(t,data); if(photo)t.photo=photo;}
        else db.teachers.push({id:'t'+crypto.randomBytes(5).toString('hex'),...data,photo:photo||''});
        logActivity('teacher','admin',(b.id?'Teacher edited: ':'Teacher added: ')+name);
        // Confirm durable storage BEFORE replying: a deploy/restart right
        // after adding a teacher must never lose the new card.
        try{ await flushSave(); }catch(e){ return send(res,500,{error:'Teacher could not be saved permanently. Please try again.'}); }
        return send(res,200,{teachers:db.teachers,saved:true}); }
      if (p==='/api/admin/teachers/delete' && req.method==='POST'){
        const {id}=await body(req); const i=db.teachers.findIndex(t=>t.id===id);
        if(i<0) return send(res,404,{error:'Teacher not found.'});
        const gone=db.teachers.splice(i,1)[0];
        logActivity('teacher','admin','Teacher deleted: '+gone.name);
        try{ await flushSave(); }catch(e){ return send(res,500,{error:'Teacher delete could not be saved permanently. Please try again.'}); }
        return send(res,200,{teachers:db.teachers,saved:true}); }
      if (p==='/api/admin/home' && req.method==='GET')
        return send(res,200,{home:db.home,teachers:db.teachers});
      if (p==='/api/admin/home' && req.method==='POST'){
        const b=await body(req,80*1024*1024);
        for(const k of ['services','account','buy']){
          const urlv=String(b[k+'VideoUrl']||'').trim();
          if(urlv&&!/^https:\/\//.test(urlv)) return send(res,400,{error:'Video URL must start with https://'});
          if(b[k+'VideoUrl']!==undefined) db.home[k+'VideoUrl']=urlv.slice(0,500);
          const fd=b[k+'VideoData'];
          if(fd){const m=/^data:video\/(mp4|webm);base64,(.+)$/.exec(fd);
            if(!m) return send(res,400,{error:'Please upload an MP4/WebM promo video.'});
            const buf=Buffer.from(m[2],'base64');
            if(buf.length>60*1024*1024) return send(res,400,{error:'Promo video is too large (max 60MB).'});
            const file=k+'.'+m[1]; await storeFile('promo',file,buf);
            db.home[k+'VideoFile']=file; db.home[k+'VideoUrl']='';}
          if(b[k+'ClearVideo']){ if(db.home[k+'VideoFile']) await deleteFile('promo',db.home[k+'VideoFile']); db.home[k+'VideoFile']='';db.home[k+'VideoUrl']='';}
        }
        if(b.liveClass){ const lcLink=String(b.liveClass.link||'').trim().slice(0,500);
          if(lcLink&&!/^https:\/\//.test(lcLink)) return send(res,400,{error:'Live class link must start with https://'});
          db.home.liveClass={title:String(b.liveClass.title||'Live Class').slice(0,160),
          time:String(b.liveClass.time||'').slice(0,160),link:lcLink,
          note:String(b.liveClass.note||'').slice(0,1000)};}
        save(); return send(res,200,{home:db.home}); }
      if (p==='/api/admin/segment-live' && req.method==='POST'){
        const b=await body(req); const seg=String(b.segment||'').toLowerCase();
        if(seg!=='english'&&!cleanSemester(seg)) return send(res,400,{error:'Choose Semester 1-8 or English.'});
        const link=String(b.link||'').trim().slice(0,500);
        if(link&&!/^https:\/\//.test(link)) return send(res,400,{error:'Live class link must start with https://'});
        if(!db.home.liveClasses)db.home.liveClasses={};
        db.home.liveClasses[seg]={title:String(b.title||'Live Class').slice(0,160),time:String(b.time||'').slice(0,160),link,note:String(b.note||'').slice(0,1000),updatedAt:new Date().toISOString()};
        save(); return send(res,200,{liveClass:db.home.liveClasses[seg],liveClasses:db.home.liveClasses}); }
      if (p==='/api/admin/videos' && req.method==='GET')
        return send(res,200,{videos:db.videos});
      if (p==='/api/admin/videos' && req.method==='POST'){
        const {title,url:vurl,fileData,fileName,courseId,chapter:vChapter}=await body(req, 80*1024*1024);
        if(!title) return send(res,400,{error:'Enter a title.'});
        const cid=courseId||'rac';
        if(!db.courses.find(c=>c.id===cid)) return send(res,404,{error:'Course not found.'});
        const v={id:crypto.randomBytes(6).toString('hex'),title:String(title).slice(0,200),courseId:cid,chapter:Math.min(100,Math.max(1,parseInt(vChapter)||1)),
          createdAt:new Date().toISOString()};
        if(fileData){ const m=/^data:video\/(mp4|webm);base64,(.+)$/.exec(fileData);
          if(!m) return send(res,400,{error:'Please upload an MP4/WebM video.'});
          v.file=v.id+'.'+m[1];
          await storeFile('videos',v.file, Buffer.from(m[2],'base64')); }
        else if(vurl && /^https:\/\//.test(vurl)) v.url=vurl;
        else return send(res,400,{error:'Please provide a video file or https URL.'});
        db.videos.unshift(v); save();
        return send(res,200,{video:v});
      }
      if (p==='/api/admin/videos/delete' && req.method==='POST'){
        const {id}=await body(req); const i=db.videos.findIndex(v=>v.id===id);
        if(i<0) return send(res,404,{error:'Not found'});
        const [v]=db.videos.splice(i,1);
        if(v.file) await deleteFile('videos',v.file);
        save(); return send(res,200,{ok:true});
      }
      if (p==='/api/admin/lessons' && req.method==='GET')
        return send(res,200,{lessons:db.lessons});
      if (p==='/api/admin/lessons' && req.method==='POST'){
        const b=await body(req, 120*1024*1024);
        const title=String(b.title||'').trim(); if(!title) return send(res,400,{error:'Enter a lesson title.'});
        const cid=b.courseId||'rac';
        if(!db.courses.find(c=>c.id===cid)) return send(res,404,{error:'Course not found.'});
        const chapter=Math.min(100,Math.max(1,parseInt(b.chapter)||1));
        const l={id:crypto.randomBytes(6).toString('hex'),title:title.slice(0,200),chapter,courseId:cid,
          noteFiles:[],createdAt:new Date().toISOString()};
        if(b.fileData){const m=/^data:video\/(mp4|webm);base64,(.+)$/.exec(b.fileData);
          if(!m) return send(res,400,{error:'Please upload an MP4/WebM video.'});
          l.file=l.id+'.'+m[1]; await storeFile('lessons',l.file,Buffer.from(m[2],'base64'));}
        else if(b.url&&/^https:\/\//.test(b.url)) l.url=b.url;
        else return send(res,400,{error:'Please provide a video file or https URL.'});
        for(const img of (Array.isArray(b.noteImages)?b.noteImages.slice(0,30):[])){
          const m=/^data:image\/(jpeg|png);base64,(.+)$/.exec(img||''); if(!m) continue;
          const fn=l.id+'-note'+l.noteFiles.length+'.'+(m[1]==='png'?'png':'jpg');
          await storeFile('lessons',fn,Buffer.from(m[2],'base64')); l.noteFiles.push(fn);}
        if(b.notePdf){const m=/^data:application\/pdf;base64,(.+)$/.exec(b.notePdf);
          if(!m) return send(res,400,{error:'Note PDF is not valid.'});
          l.notePdf=l.id+'-note.pdf'; await storeFile('lessons',l.notePdf,Buffer.from(m[1],'base64'));}
        db.lessons.push(l); logActivity('lesson','admin',title+' (Chapter '+chapter+')'); save();
        return send(res,200,{lesson:l});
      }
      if (p==='/api/admin/lessons/delete' && req.method==='POST'){
        const {id}=await body(req); const i=db.lessons.findIndex(l=>l.id===id);
        if(i<0) return send(res,404,{error:'Not found'});
        const [l]=db.lessons.splice(i,1);
        for(const f of [l.file,l.notePdf,...(l.noteFiles||[])]) if(f) await deleteFile('lessons',f);
        save(); return send(res,200,{ok:true});
      }
      if (p==='/api/admin/suggestions' && req.method==='GET')
        return send(res,200,{suggestions:db.suggestions});
      if (p==='/api/admin/suggestions' && req.method==='POST'){
        const b=await body(req, 80*1024*1024);
        const title=String(b.title||'').trim(); if(!title) return send(res,400,{error:'Enter a suggestion title.'});
        const m=/^data:application\/pdf;base64,(.+)$/.exec(b.pdfData||'');
        if(!m) return send(res,400,{error:'Please upload a PDF file.'});
        const x={id:crypto.randomBytes(6).toString('hex'),title:title.slice(0,200),
          subject:String(b.subject||'').trim().slice(0,120),
          examDate:String(b.examDate||'').trim().slice(0,30),createdAt:new Date().toISOString()};
        x.file=x.id+'.pdf';
        await storeFile('suggestions',x.file,Buffer.from(m[1],'base64'));
        db.suggestions.push(x); logActivity('suggestion','admin',title); save();
        return send(res,200,{suggestion:x});
      }
      if (p==='/api/admin/suggestions/delete' && req.method==='POST'){
        const {id}=await body(req); const i=db.suggestions.findIndex(x=>x.id===id);
        if(i<0) return send(res,404,{error:'Not found'});
        const [x]=db.suggestions.splice(i,1);
        if(x.file) await deleteFile('suggestions',x.file);
        save(); return send(res,200,{ok:true});
      }
    }
    return send(res,404,{error:'not found'});
  }catch(e){ console.log('ERR',p,e.message);
    if(e&&e.status&&e.publicMsg) return send(res,e.status,{error:e.publicMsg});
    return send(res,500,{error:'Server problem, please try again later.'}); }
});
process.on('SIGTERM', async ()=>{ try{ await Promise.race([flushSave(), new Promise(r=>setTimeout(r,8000))]); }catch(e){} process.exit(0); });
process.on('SIGINT', async ()=>{ try{ await flushSave(); }catch(e){} process.exit(0); });server.headersTimeout=20000; server.requestTimeout=180000; server.keepAliveTimeout=10000;

initStorage()
  .then(()=>server.listen(PORT, ()=>console.log('Schooling server on port', PORT, '- storage:', storageState.mode)))
  .catch(e=>{ console.error('FATAL: durable storage init failed, refusing to start empty:', e.message); process.exit(1); });
