import { pathToFileURL } from 'node:url';
import { PromptService } from './server/services/prompt-service.mjs';
import { STYLE_KEY, getStoryStyles, saveStoryStyle } from './server/services/story-style-service.mjs';
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { config } from './server/config.mjs';
import { SqliteClient } from './server/storage/sqlite-client.mjs';
import { BlobStore } from './server/storage/blob-store.mjs';
import { LocalOwnerService } from './server/security/local-owner-service.mjs';
import { loadOrCreateSecretKey } from './server/security/secrets.mjs';
import { sendJson, sendEmpty, sendBytes, readJson, readBytes } from './server/http/response.mjs';
import { HttpError, errorPayload } from './server/http/errors.mjs';
import { DocumentService } from './server/services/document-service.mjs';
import { SourceIntegrationService } from './server/services/source-integration-service.mjs';
import { LibraryService } from './server/services/library-service.mjs';
import { ConnectionService } from './server/services/connection-service.mjs';
import { ProviderClient } from './server/services/provider-client.mjs';
import { JobService, JobQueue } from './server/services/job-service.mjs';
import { QueryService } from './server/services/query-service.mjs';
import { StoryMemoryService } from './server/services/story-memory-service.mjs';
import { StoryService } from './server/services/story-service.mjs';
import { CardService } from './server/services/card-service.mjs';
import { CardRevisionService } from './server/services/card-revision-service.mjs';
import { CharacterRuntimeService } from './server/services/character-runtime-service.mjs';
import { GenerationService } from './server/services/generation-service.mjs';
import { ChapterNavigationDraftService } from './server/services/chapter-navigation-draft-service.mjs';
import { BackupService, BackupServiceError } from './server/services/backup-service.mjs';
import { StoryPrefetchService } from './server/services/story-prefetch-service.mjs';
import { ArchiveCommandService } from './server/services/archive-command-service.mjs';
import { WEB_SCHEMA_VERSION } from './shared/schema/versions.mjs';

const packageJson=JSON.parse(await readFile(new URL('./package.json',import.meta.url),'utf8'));
const safeHeaders={
  'x-content-type-options':'nosniff',
  'x-frame-options':'DENY',
  'referrer-policy':'no-referrer',
  'cross-origin-resource-policy':'same-origin',
  'permissions-policy':'camera=(), microphone=(), geolocation=()',
  'content-security-policy':"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'"
};

function isLoopback(address='') {
  return address==='127.0.0.1'||address==='::1'||address==='::ffff:127.0.0.1';
}

function loopbackHost(host='') {
  const value=String(host).toLowerCase();
  const name=value.startsWith('[')?value.slice(1,value.indexOf(']')):value.split(':')[0];
  return name==='localhost'||name==='127.0.0.1'||name==='::1';
}

function secureRequest(request) {
  return config.secureCookies||request.headers['x-forwarded-proto']==='https'||request.headers.origin?.startsWith('https://');
}

function checkHost(request) {
  const remote=request.socket.remoteAddress||'';
  const host=request.headers.host||'';
  const proxyHost=config.publicOrigin?new URL(config.publicOrigin).host:'';
  if(!isLoopback(remote))throw new HttpError(403,'host_denied','仅允许本机或受信 HTTPS 入口访问。');
  if(!loopbackHost(host)&&host!==proxyHost)throw new HttpError(403,'host_denied','请求 Host 不属于已配置的本地入口。');
  if(!loopbackHost(host)&&(!config.trustedProxy||request.headers['x-forwarded-proto']!=='https'))throw new HttpError(403,'https_required','受信代理必须通过 HTTPS 提供访问。');
}

function checkOrigin(request) {
  const origin=request.headers.origin;
  if(!origin)return;
  const requestOrigin=`${secureRequest(request)?'https':'http'}://${request.headers.host}`;
  if(origin!==requestOrigin&&origin!==config.publicOrigin)throw new HttpError(403,'origin_denied','请求来源不匹配。');
  if(config.publicOrigin&&origin===config.publicOrigin&&request.headers['x-forwarded-proto']!=='https')throw new HttpError(403,'https_required','外部访问必须通过受信 HTTPS 代理。');
}

function routeSegments(pathname) {
  try { return pathname.split('/').filter(Boolean).map(decodeURIComponent); }
  catch { throw new HttpError(400,'path_invalid','URL 路径编码无效。'); }
}

function publicConnectionFromResult(result) {
  return { ...result, connections:result.connections?.map(({api_key,...row})=>row) };
}

function publicUsage(value) {
  let usage=value;
  if(typeof usage==='string')try{usage=JSON.parse(usage);}catch{return null;}
  if(!usage||typeof usage!=='object')return null;
  const fields=['usage_version','provider','model','input_tokens','output_tokens','total_tokens','cached_tokens','cache_hit_available','cache_known_records','cache_unknown_records','cache_field','cache_conflict','cache_invalid','cache_rate_available','cache_hit_rate','cache_write_tokens','input_source','output_source','estimated','settlement_status','tool_rounds'];
  return Object.fromEntries(fields.filter((field)=>Object.hasOwn(usage,field)).map((field)=>[field,usage[field]]));
}

function backupHttpError(error) {
  if (!(error instanceof BackupServiceError)) return error;
  const code=error.code||'backup_invalid';
  let status=['invalid_container','unsupported_container','container_length_mismatch'].includes(code)?400:422;
  if(code==='restore_conflict')status=409;
  else if(code==='owner_not_found')status=404;
  else if(code.includes('limit_exceeded')||code==='container_limit_exceeded')status=413;
  else if(code==='invalid_stored_json')status=500;
  return new HttpError(status,code,status>=500?'备份操作暂时无法完成。':error.message);
}

export async function createRuntime(runtimeConfig=config) {
  await mkdir(runtimeConfig.blobDir,{recursive:true,mode:0o700});
  await mkdir(runtimeConfig.tempDir,{recursive:true,mode:0o700});
  const db=new SqliteClient(runtimeConfig.databasePath);
  await db.get('SELECT 1 AS ready');
  const blobs=new BlobStore(runtimeConfig.blobDir,runtimeConfig.tempDir);
  const secretKey=loadOrCreateSecretKey(runtimeConfig.secretKeyPath);
  const ownerService=new LocalOwnerService(db,runtimeConfig.dataDir);
  const localOwnerId=await ownerService.ensureOwner();
  const library=new LibraryService({db,blobs});
  const documents=new DocumentService({db,blobs,tempDir:runtimeConfig.tempDir,maxBytes:runtimeConfig.maxDocumentBytes,urlTimeoutMs:runtimeConfig.urlTimeoutMs,maxUrlRedirects:runtimeConfig.maxUrlRedirects});
  const cards=new CardService({db,library});
  const connections=new ConnectionService({db,secretKey});
  const prompts=new PromptService(db);
  const provider=new ProviderClient({db,timeoutMs:runtimeConfig.urlTimeoutMs,prompts});
  const jobs=new JobService(db);
  const stories=new StoryService({db,blobs,jobs,provider,connections,library,cards});
  const storyMemory=new StoryMemoryService({stories,jobs,connections,provider,db});
  stories.storyMemory = storyMemory;
  const archiveCommands=new ArchiveCommandService({stories});
  const storyPrefetch=new StoryPrefetchService({db,blobs,stories,jobs});
  stories.prefetch=storyPrefetch;
  const generations=new GenerationService({db,library,documents,cards,connections,provider,jobs,stories});
  const cardRevisions=new CardRevisionService({jobs,connections,provider,stories,cards,generations,archiveCommands});
  const sourceIntegrations=new SourceIntegrationService({db,documents});
  const navigationDrafts=new ChapterNavigationDraftService({db,stories,jobs,connections,provider});
  const characterRuntime=new CharacterRuntimeService({stories,jobs,connections,provider,db});
  const queries=new QueryService({db,jobs,provider,connections,library,cards,stories,prompts,archiveCommands,generations});
  const backups=new BackupService({db,blobs,applicationVersion:packageJson.version,limits:{maxTotalBytes:runtimeConfig.maxBundleBytes,maxManifestBytes:runtimeConfig.maxBundleManifestBytes}});
  const handlers={
    story_turn:(job)=>stories.executeTurn(job),
    story_memory_compression:(job)=>storyMemory.execute(job),
    story_prefetch:(job)=>storyPrefetch.execute(job),
    query:(job)=>queries.execute(job),
    generation:(job)=>generations.execute(job),
    card_revision:(job)=>cardRevisions.execute(job),
    chapter_navigation_draft:(job)=>navigationDrafts.execute(job),
    character_inference:(job)=>generations.executeInference(job),
    character_runtime:(job)=>characterRuntime.execute(job),
    connection_test:async(job)=>{
      const connection=await connections.fromSnapshot(job.owner_id,job.request.connection_snapshot);
      return provider.testConnection({ownerId:job.owner_id,connection,jobId:job.id});
    }
  };
  const queue=new JobQueue({db,jobs,handlers,concurrency:2});
  storyMemory.queue = queue;
  stories.queue = queue;
  await queue.recover();
  const server=createServer((request,response)=>handle(request,response,{runtimeConfig,db,localOwnerId,library,documents,cards,connections,provider,jobs,queue,stories,storyMemory,archiveCommands,storyPrefetch,queries,generations,cardRevisions,sourceIntegrations,navigationDrafts,characterRuntime,backups}));
  server.on('clientError',(_error,socket)=>socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'));
  return {server,db,ownerId:localOwnerId,library,documents,cards,connections,provider,prompts,jobs,queue,stories,storyMemory,archiveCommands,storyPrefetch,queries,generations,navigationDrafts,characterRuntime,backups};
}

async function handle(request,response,services) {
  const {runtimeConfig,db,localOwnerId,library,documents,cards,connections,provider,jobs,queue,stories,storyMemory,archiveCommands,storyPrefetch,queries,generations,cardRevisions,sourceIntegrations,navigationDrafts,characterRuntime,backups}=services;
  const started=Date.now();
  const requestId=randomUUID();
  let keepOpen=false;
  response.setHeader('x-request-id',requestId);
  for(const [key,value] of Object.entries(safeHeaders))response.setHeader(key,value);
  let status=500;
  try {
    checkHost(request);
    const url=new URL(request.url||'/',`http://${request.headers.host||'127.0.0.1'}`);
    const segments=routeSegments(url.pathname);
    if(segments.length===0&&request.method==='GET'){
      const page=await readFile(new URL('./public/index.html',import.meta.url));
      status=200;
      response.writeHead(status,{'content-type':'text/html; charset=utf-8','cache-control':'no-store'});
      response.end(page);
      return;
    }
    if(segments[0]==='assets'&&request.method==='GET'){
      const asset=segments.slice(1).join('/');
      if(!asset||asset.includes('..')||asset.includes('\\'))throw new HttpError(404,'not_found','文件不存在。');
      const allowed=new Set(['reader-excerpts.mjs','composer-viewport.mjs','request-recovery.mjs','chapter-segments-view.mjs','portrait-sidebar-layout.mjs','portrait-sidebar-layout.css','app.mjs','story-turn-submission.mjs','story-message-window.mjs','archive-editor.mjs','prompt-editor.mjs','story-text-styles.mjs','status-notifications.mjs','memory-compression-diagnostics.mjs','story-location-view.mjs','story-calendar-controls.mjs','domain/story-time.mjs','domain/request-duration.mjs','styles.css','favicon.svg','roleplay-roster-view.mjs','intimacy-editor.mjs','domain/character-profile-contract.mjs','domain/character-context-policy.mjs','domain/source-cursor-marks.mjs','domain/story-location-state.mjs','character-roster.mjs','domain/card-adapter.mjs','domain/source-text.mjs','domain/source-window.mjs','domain/world-runtime.mjs','domain/character-visibility.mjs','domain/character-state-schema.mjs','domain/character-state-projection.mjs','domain/story-memory-visibility.mjs','domain/character-state-patch.mjs','domain/story-turn-projection.mjs']);
      if(!allowed.has(asset))throw new HttpError(404,'not_found','文件不存在。');
      const fileUrl=asset.startsWith('domain/')?new URL(`./shared/${asset}`,import.meta.url):new URL(`./public/${asset}`,import.meta.url);
      const bytes=await readFile(fileUrl);
      status=200;
      response.writeHead(status,{'content-type':asset.endsWith('.css')?'text/css; charset=utf-8':asset.endsWith('.svg')?'image/svg+xml':'text/javascript; charset=utf-8','cache-control':'no-store'});
      response.end(bytes);
      return;
    }
    if(segments[0]!=='api'||segments[1]!=='v1')throw new HttpError(404,'not_found','接口不存在。');
    const api=segments.slice(2);
    const method=request.method||'GET';
    if(['POST','PUT','PATCH','DELETE'].includes(method))checkOrigin(request);
    const ownerId=localOwnerId;
    const json=async()=>readJson(request,runtimeConfig.maxJsonBytes);

    if(api[0]==='health'&&method==='GET'){
      const ready=await db.get('SELECT 1 AS ready');
      const ok=ready?.ready===1;
      status=ok?200:503;sendJson(response,status,{status:ok?'ok':'degraded',runtime:process.version,sqlite:ok?'ok':'unknown',time:new Date().toISOString()});return;
    }
    if(api[0]==='capabilities'&&method==='GET'){
      status=200;sendJson(response,status,{api_version:'v1',web_schema_version:WEB_SCHEMA_VERSION,node:process.version,sqlite:'node:sqlite via worker',authentication:false,local_mode:true,setup_required:false,features:{reader:true,workspaces:true,stories:true,story_turns:true,story_prefetch:true,story_world_lifecycle:true,story_archive_assistant:true,source_scope_preview:true,character_artifacts:true,character_templates:true,provider_connection:true,chat:true,generation_candidates:true,character_field_inference:true,chapter_preparation:false,portable_backup:true,full_bundle:false,semantic_embeddings:false,legacy_migration:false,rumu_parity:false,mobile_device_verified:false}});return;
    }
    if(api[0]==='backups'){
      if(api.length===2&&api[1]==='export'&&method==='GET'){
        const bundle=await backups.exportBundle(ownerId);
        status=200;sendBytes(response,status,bundle.bytes,'application/vnd.chuanshu.web-bundle','chuanshu-web-backup.cswb');return;
      }
      if(api.length===3&&api[1]==='imports'&&api[2]==='validate'&&method==='POST'){
        const maxBytes=runtimeConfig.maxBundleBytes+(runtimeConfig.maxBundleManifestBytes??64*1024*1024)+128;
        const bundle=await readBytes(request,maxBytes);
        try { status=200;sendJson(response,status,await backups.dryRunImport(bundle,{ownerId}));return; }
        catch(error) { throw backupHttpError(error); }
      }
      if(api.length===2&&api[1]==='imports'&&method==='POST'){
        const maxBytes=runtimeConfig.maxBundleBytes+(runtimeConfig.maxBundleManifestBytes??64*1024*1024)+128;
        const bundle=await readBytes(request,maxBytes);
        try { status=200;sendJson(response,status,await backups.restoreBundle(bundle,{ownerId}));return; }
        catch(error) { throw backupHttpError(error); }
      }
    }
    if(api[0]==='preparation-jobs'||(api.length===3&&api[0]==='stories'&&api[2]==='roleplay-preparation'))throw new HttpError(410,'chapter_preparation_retired','章节资料生成已停用，请直接阅读原文。');
    if(api[0]==='workspaces'){
      if(api.length===3&&api[2]==='characters'&&method==='GET'){status=200;sendJson(response,status,await cards.listWorkspaceCharacters(ownerId,api[1],{kind:url.searchParams.get('kind')||'candidate',offset:url.searchParams.get('offset'),limit:url.searchParams.get('limit')}));return;}
      if(api.length===1&&method==='GET'){status=200;sendJson(response,status,await library.listWorkspaces(ownerId));return;}
      if(api.length===1&&method==='POST'){status=201;sendJson(response,status,await library.createWorkspace(ownerId,await json()));return;}
      if(api.length===2&&method==='GET'){status=200;sendJson(response,status,await library.getWorkspace(ownerId,api[1]));return;}
      if(api.length===2&&method==='PATCH'){status=200;sendJson(response,status,await library.updateWorkspace(ownerId,api[1],await json()));return;}
      if(api.length===2&&method==='DELETE'){status=200;sendJson(response,status,await library.deleteWorkspace(ownerId,api[1],url.searchParams.get('confirm')==='1'));return;}
      if(api.length===3&&api[2]==='documents'&&method==='GET'){status=200;sendJson(response,status,await library.listDocuments(ownerId,api[1]));return;}
      if(api.length===3&&api[2]==='documents'&&method==='POST'){const body=await json();status=201;sendJson(response,status,await library.attachDocument(ownerId,api[1],body.document_id));return;}
      if(api.length===3&&api[2]==='documents'&&method==='DELETE'){const body=await json();await library.detachDocument(ownerId,api[1],body.document_id);status=204;sendEmpty(response,status);return;}
      if(api.length===4&&api[2]==='documents'&&method==='DELETE'){await library.detachDocument(ownerId,api[1],api[3]);status=204;sendEmpty(response,status);return;}
    }
    if(api[0]==='documents'){
      if(api.length===1&&method==='GET'){status=200;sendJson(response,status,await library.listDocuments(ownerId,url.searchParams.get('workspace_id')||''));return;}
      if(api.length===2&&api[1]==='imports'&&method==='POST'){
        let result;
        if((request.headers['content-type']||'').includes('application/json')){
          const body=await json();
          if(typeof body.url==='string')result=await documents.importUrl(ownerId,body.workspace_id,body);
          else result=await documents.importText(ownerId,body.workspace_id,body);
        }else{
          const workspaceId=String(request.headers['x-workspace-id']||'');
          let filename='', title='';
          const metaVersion=String(request.headers['x-upload-meta-version']||'');
          if(metaVersion==='1'){
            const rawFilenameEncoded=request.headers['x-file-name-encoded'];
            const rawTitleEncoded=request.headers['x-title-encoded'];
            if(rawFilenameEncoded!=null){
              if(typeof rawFilenameEncoded!=='string'||rawFilenameEncoded.length>2048)throw new HttpError(400,'metadata_invalid','文件名元数据长度超限。');
              try{filename=decodeURIComponent(rawFilenameEncoded);}catch{throw new HttpError(400,'metadata_invalid','文件名编码无效。');}
            }
            if(rawTitleEncoded!=null){
              if(typeof rawTitleEncoded!=='string'||rawTitleEncoded.length>2048)throw new HttpError(400,'metadata_invalid','标题元数据长度超限。');
              try{title=decodeURIComponent(rawTitleEncoded);}catch{throw new HttpError(400,'metadata_invalid','标题编码无效。');}
            }
          }
          if(!filename)filename=String(request.headers['x-file-name']||'');
          if(!title)title=String(request.headers['x-title']||'');
          result=await documents.importRaw(ownerId,workspaceId,request,filename,title);
        }
        queue.wake();status=201;sendJson(response,status,result);return;
      }
      if(api.length===2&&method==='GET'){status=200;sendJson(response,status,await library.getDocument(ownerId,api[1]));return;}
      if(api.length===2&&method==='PATCH'){status=200;sendJson(response,status,await library.renameDocument(ownerId,api[1],await json()));return;}
      if(api.length===2&&method==='DELETE'){status=200;sendJson(response,status,await library.deleteDocument(ownerId,api[1],url.searchParams.get('confirm')==='1'));return;}
      if(api.length===3&&api[2]==='workspaces'&&method==='GET'){
        const doc=await library.getDocument(ownerId,api[1]);
        status=200;sendJson(response,status,{document_id:api[1],workspace_ids:doc.workspace_ids||[]});return;
      }
      if(api.length===3&&api[2]==='workspaces'&&method==='POST'){
        const body=await json();
        const wsId=String(body.workspace_id||'').trim();
        if(!wsId)throw new HttpError(400,'workspace_id_required','必须提供 workspace_id。');
        status=201;sendJson(response,status,await library.attachDocument(ownerId,wsId,api[1]));return;
      }
      if(api.length===3&&api[2]==='workspaces'&&method==='DELETE'){
        const body=await json();
        const wsId=String(body.workspace_id||'').trim();
        if(!wsId)throw new HttpError(400,'workspace_id_required','必须提供 workspace_id。');
        await library.detachDocument(ownerId,wsId,api[1]);status=204;sendEmpty(response,status);return;
      }
      if(api.length===4&&api[2]==='workspaces'&&method==='DELETE'){
        await library.detachDocument(ownerId,api[3],api[1]);status=204;sendEmpty(response,status);return;
      }
      if(api.length===3&&api[2]==='reslice'&&method==='POST'){
        const body=await json();
        if(!['preview','apply'].includes(body?.mode))throw new HttpError(400,'chapter_plan_invalid','请选择预览或应用。');
        const result=await documents.reindexChapters(ownerId,body.workspace_id,api[1],body.source_revision,{mode:body.mode,plan_id:body.plan_id});
        status=200;
        sendJson(response,status,body.mode==='preview' ? result : {source_revision:result.document.source_revision,chapter_count:result.chapter_count,reused:result.reused});
        return;
      }

      if(api.length===3&&api[2]==='chapters'&&method==='GET'){
        status=200;sendJson(response,status,await library.listChapters(ownerId,api[1],{storyId:url.searchParams.get('story_id'),offset:url.searchParams.get('offset'),limit:url.searchParams.get('limit')}));return;
      }
      if(api.length===3&&api[2]==='search'&&method==='GET'){
        status=200;sendJson(response,status,await library.searchDocument(ownerId,api[1],url.searchParams.get('q')||'',url.searchParams.get('limit')));return;
      }
      if(api.length===3&&api[2]==='artifacts'&&method==='GET'){status=200;sendJson(response,status,await cards.listArtifacts(ownerId,api[1],{deleted:url.searchParams.get('deleted')==='1'}));return;}
      if(api.length===3&&api[2]==='artifacts'&&method==='POST'){status=201;sendJson(response,status,await cards.saveArtifact(ownerId,api[1],await json()));return;}
      if(api.length===4&&api[2]==='artifacts'&&method==='DELETE'){status=200;sendJson(response,status,await cards.deleteArtifactAlias(ownerId,api[1],api[3],await json()));return;}
      if(api.length===5&&api[2]==='artifacts'&&api[4]==='restore'&&method==='POST'){status=200;sendJson(response,status,await cards.restoreArtifactAlias(ownerId,api[1],api[3],await json()));return;}
    }
    if(api[0]==='artifacts'&&api.length===2&&method==='GET'){status=200;sendJson(response,status,await cards.getArtifact(ownerId,api[1]));return;}
    if(api[0]==='character-templates'){
      if(api.length===1&&method==='GET'){status=200;sendJson(response,status,await cards.listTemplates(ownerId,url.searchParams.get('workspace_id')||''));return;}
      if(api.length===1&&method==='POST'){status=201;sendJson(response,status,await cards.saveTemplate(ownerId,await json()));return;}
      if(api.length===2&&api[1]==='trash'&&method==='GET'){status=200;sendJson(response,status,await cards.listTemplateTrash(ownerId,url.searchParams.get('workspace_id')||''));return;}
      if(api.length===3&&api[2]==='restore'&&method==='POST'){status=200;sendJson(response,status,await cards.restoreTemplate(ownerId,api[1],await json()));return;}
      if(api.length===2&&method==='GET'){status=200;sendJson(response,status,await cards.getTemplate(ownerId,api[1]));return;}
      if(api.length===2&&method==='PATCH'){const body=await json();status=200;sendJson(response,status,await cards.saveTemplate(ownerId,body,api[1]));return;}
      if(api.length===2&&method==='DELETE'){status=200;sendJson(response,status,await cards.deleteTemplate(ownerId,api[1],await json()));return;}
      if(api.length===3&&api[2]==='instantiate'&&method==='POST'){
        const body=await json();
        const template=await cards.getTemplate(ownerId,api[1]);
        if(template.kind==='decision'){
          const storyId=String(body.story_id||'').trim();
          const requestId=String(body.request_id||'').trim();
          if(!storyId||!requestId||requestId.length>200||!Number.isSafeInteger(Number(body.base_revision))||Number(body.base_revision)<0)throw new HttpError(400,'decision_template_target_required','规则卡模板实例化需要 story_id、有效 base_revision 与 request_id。');
          const id=`decision_${createHash('sha256').update(`${storyId}\0${template.id}\0${requestId}`).digest('hex').slice(0,40)}`;
          const actionId=`decision-template:${createHash('sha256').update(`${storyId}\0${template.id}\0${requestId}`).digest('hex')}`;
          if(template.workspace_id && (await stories.get(ownerId,storyId)).workspace_id!==template.workspace_id)throw new HttpError(409,'template_workspace_mismatch','规则模板不属于当前工作区。');
          const created=await archiveCommands.createDecisionCard(ownerId,storyId,{base_revision:body.base_revision,action_id:actionId,card:{...template.data,id,enabled:true,extra:{chuanshu:{web_origin_template:{id:template.id,revision:template.current_revision}}}}});
          status=created.idempotent?200:201;sendJson(response,status,created);return;
        }
        status=201;sendJson(response,status,await cards.instantiate(ownerId,api[1],body.document_id,body));return;
      }
    }
    if(api[0]==='chapters'&&api.length===3&&api[2]==='text'&&method==='GET'){
      const start=Number(url.searchParams.get('start')||0);
      const end=url.searchParams.has('end')?Number(url.searchParams.get('end')):null;
      if(!Number.isSafeInteger(start)||start<0||(end!==null&&(!Number.isSafeInteger(end)||end<start)))throw new HttpError(416,'codepoint_range_invalid','原文码点范围无效。');
      status=200;sendJson(response,status,await documents.getChapterText(ownerId,api[1],start,end));return;
    }
    if(api[0]==='reader-progress'){
      if(method==='GET'){status=200;sendJson(response,status,await library.getProgress(ownerId,url.searchParams.get('workspace_id'),url.searchParams.get('document_id')));return;}
      if(method==='PUT'){status=200;sendJson(response,status,await library.saveProgress(ownerId,await json()));return;}
    }
    if(api[0]==='bookmarks'){
      if(method==='GET'){status=200;sendJson(response,status,await library.listBookmarks(ownerId,url.searchParams.get('workspace_id'),url.searchParams.get('document_id')));return;}
      if(method==='POST'){status=201;sendJson(response,status,await library.saveBookmark(ownerId,await json()));return;}
      if(method==='DELETE'){await library.deleteBookmark(ownerId,url.searchParams.get('id'));status=204;sendEmpty(response,status);return;}
    }
    if(api[0]==='source-scopes'&&api[1]==='preview'&&method==='POST'){
      status=200;sendJson(response,status,await library.previewSourceScope(ownerId,await json()));return;
    }
    if(api[0]==='generation-candidates'&&api.length===1&&method==='GET'){status=200;sendJson(response,status,await generations.listCandidates(ownerId,url.searchParams.get('document_id'),url.searchParams.get('limit'),url.searchParams.get('workspace_id')||''));return;}
    if(api[0]==='generation-candidates'&&api.length===2&&method==='DELETE'){status=200;sendJson(response,status,await generations.deleteCandidate(ownerId,api[1]));return;}
    if(api[0]==='generation-candidates'&&api.length===1&&method==='DELETE'){status=200;sendJson(response,status,await generations.clearCandidates(ownerId,url.searchParams.get('document_id'),url.searchParams.get('workspace_id')||''));return;}
    if(api[0]==='stories'&&api[2]==='sync-generated-characters'&&method==='POST'){
      const body=await json();let story=await stories.get(ownerId,api[1]);if(Number(body.base_revision)!==story.revision)throw new HttpError(409,'story_revision_conflict','故事已更新。');
      const listed=await generations.listCandidates(ownerId,story.document_id,100);const ids=Array.isArray(body.candidate_ids)?new Set(body.candidate_ids.map(String)):null;const candidates=listed.candidates.filter((item)=>(!ids||ids.has(String(item.id)))&&['ready','applied'].includes(item.status));const applications=[];
      for(const candidate of candidates.reverse()){try{applications.push(await generations.autoApplyCandidate(ownerId,candidate.id,story.id));}catch(error){applications.push({candidate_id:candidate.id,status:'pending',error:{code:error.code||'application_failed',message:error.message}});}}
      story=await stories.get(ownerId,story.id);const preparation=await characterRuntime.enqueue(ownerId,story.id,{base_revision:story.revision,request_id:body.request_id||randomUUID()});queue.wake();status=202;sendJson(response,status,{applications,preparation,story_revision:story.revision});return;
    }
    if(api[0]==='stories'&&api[2]==='prepare-characters'&&method==='POST'){const result=await characterRuntime.enqueue(ownerId,api[1],await json());queue.wake();status=202;sendJson(response,status,result);return;}
    if(api[0]==='generation-jobs'&&api.length===1&&method==='POST'){
      const result=await generations.enqueue(ownerId,await json());queue.wake();status=202;sendJson(response,status,result);return;
    }
    if(api[0]==='card-revisions'&&api.length===1&&method==='POST'){
      const job=await cardRevisions.enqueue(ownerId,await json());
      queue.wake();status=202;sendJson(response,status,{job_id:job.id,status:job.status});return;
    }
    if(api[0]==='card-revisions'&&api.length===3&&api[2]==='confirm'&&method==='POST'){
      const result=await cardRevisions.apply(ownerId,api[1]);
      status=200;sendJson(response,status,result);return;
    }
    if(api[0]==='source-integrations'&&api.length===2&&method==='POST'){
      if(api[1]==='preview'){
        status=200;sendJson(response,status,await sourceIntegrations.preview(ownerId,await json()));return;
      }
      if(api[1]==='apply'){
        const result=await sourceIntegrations.apply(ownerId,await json());
        status=result.reused?200:201;sendJson(response,status,result);return;
      }
    }
    if(api[0]==='candidates'&&api.length===2&&method==='GET'){
      status=200;sendJson(response,status,await generations.getCandidate(ownerId,api[1]));return;
    }
    if(api[0]==='candidates'&&api.length===2&&(method==='PATCH'||method==='PUT'||method==='POST')){
      const body=await json();
      status=200;sendJson(response,status,await generations.editCandidate(ownerId,api[1],body));return;
    }
    if(api[0]==='candidates'&&api.length===2&&method==='DELETE'){
      status=200;sendJson(response,status,await generations.deleteCandidate(ownerId,api[1]));return;
    }
    if(api[0]==='candidates'&&api.length===3&&api[2]==='apply'&&method==='POST'){
      const body=await json();
      status=200;sendJson(response,status,body.story_id?await generations.applyCandidateToStory(ownerId,api[1],body):await generations.applyCandidate(ownerId,api[1],body));return;
    }
    if(api[0]==='stories'){
      if(api.length===3&&api[2]==='workspace-characters'&&method==='POST'){const saved=await stories.addWorkspaceRole(ownerId,api[1],await json());status=200;sendJson(response,status,saved);return;}
      if(api.length===1&&method==='GET'){status=200;sendJson(response,status,await stories.list(ownerId,url.searchParams.get('workspace_id')||'',url.searchParams.get('summary')==='1'));return;}
      if(api.length===1&&method==='POST'){status=201;sendJson(response,status,await stories.create(ownerId,await json()));return;}
      if(api.length===2&&api[1]==='trash'&&method==='GET'){status=200;sendJson(response,status,await stories.listTrash(ownerId,url.searchParams.get('workspace_id')||''));return;}
      if(api.length===2&&method==='GET'){status=200;sendJson(response,status,url.searchParams.get('summary')==='1'?await stories.getSummary(ownerId,api[1]):await stories.get(ownerId,api[1]));return;}
      if(api.length===2&&method==='PATCH'){
        const body=await json();
        if(!body||typeof body!=='object'||Array.isArray(body)||Object.keys(body).some((key)=>!['title','request_id','base_revision'].includes(key)))throw new HttpError(400,'story_rename_request_invalid','改名请求包含无效字段。');
        const title=typeof body.title==='string'?body.title.trim():'';
        if(!title||Array.from(title).length>120)throw new HttpError(400,'story_title_invalid','存档名称不能为空且不能超过 120 个字符。');
        const applied=await archiveCommands.applyCommands(ownerId,api[1],{
          request_id:body.request_id,
          base_revision:body.base_revision,
          commands:[{id:'rename-story-title',op:'update',entity_type:'world_profile',entity_id:'world',patch:{title}}],
        });
        const story=await stories.get(ownerId,api[1]);
        status=200;sendJson(response,status,{...story,receipt:applied.receipt});return;
      }
      if(api.length===2&&method==='DELETE'){await stories.delete(ownerId,api[1],await json());status=204;sendEmpty(response,status);return;}
      if(api.length===3&&api[2]==='restore'&&method==='POST'){status=200;sendJson(response,status,await stories.restore(ownerId,api[1],await json()));return;}
      if(api.length===3&&api[2]==='memory-compression-jobs'&&method==='POST'){const result=await storyMemory.enqueue(ownerId,api[1],await json());queue.wake();status=202;sendJson(response,status,result);return;}
      if(api.length===3&&api[2]==='memory-compression'&&method==='POST'){status=200;sendJson(response,status,await storyMemory.apply(ownerId,api[1],await json()));return;}
      if(api.length===3&&api[2]==='auto-memory-compression'&&method==='POST'){
        const result=await storyMemory.scheduleAutoCompress(ownerId,api[1]);
        if(result?.job_id)queue.wake();
        status=result?.job_id?202:200;
        sendJson(response,status,result||{status:'skipped'});
        return;
      }
      if(api.length===3&&api[2]==='commands'&&method==='GET'){status=200;sendJson(response,status,await archiveCommands.listCommandReceipts(ownerId,api[1],url.searchParams.get('limit')));return;}
      if(api.length===3&&api[2]==='commands'&&method==='POST'){const result=await archiveCommands.applyCommands(ownerId,api[1],await json());status=200;sendJson(response,status,result);return;}
      if(api.length===4&&api[2]==='commands'&&method==='GET'){status=200;sendJson(response,status,await archiveCommands.getCommandReceipt(ownerId,api[1],api[3]));return;}
      if(api.length===5&&api[2]==='commands'&&api[4]==='undo'&&method==='POST'){status=200;sendJson(response,status,await archiveCommands.undoCommands(ownerId,api[1],api[3]));return;}
      if(api.length===3&&api[2]==='decision-cards'&&method==='GET'){status=200;sendJson(response,status,await archiveCommands.listDecisionCards(ownerId,api[1]));return;}
      if(api.length===3&&api[2]==='decision-cards'&&method==='POST'){const result=await archiveCommands.createDecisionCard(ownerId,api[1],await json());status=result.idempotent?200:201;sendJson(response,status,result);return;}
      if(api.length===4&&api[2]==='decision-cards'&&method==='PATCH'){status=200;sendJson(response,status,await archiveCommands.updateDecisionCard(ownerId,api[1],api[3],await json()));return;}
      if(api.length===4&&api[2]==='decision-cards'&&method==='DELETE'){status=200;sendJson(response,status,await archiveCommands.deleteDecisionCard(ownerId,api[1],api[3],await json()));return;}
      if(api.length===3&&api[2]==='character-inferences'&&method==='GET'){
        const characterId=url.searchParams.get('character_id')||'';
        if(!characterId)throw new HttpError(400,'character_id_required','请选择角色。');
        status=200;sendJson(response,status,await generations.latestInferenceCandidate(ownerId,api[1],characterId));return;
      }
      if(api.length===3&&api[2]==='character-inferences'&&method==='POST'){
        const body=await json();
        const result=await generations.enqueueInference(ownerId,{...body,story_id:api[1]});
        queue.wake();status=202;sendJson(response,status,result);return;
      }
      if(api.length===5&&api[2]==='character-inferences'&&api[4]==='apply'&&method==='POST'){
        status=200;sendJson(response,status,await generations.applyInference(ownerId,api[1],api[3],await json(),stories));return;
      }
      if(api.length===3&&api[2]==='chapter-navigation'&&method==='GET'){status=200;sendJson(response,status,await stories.chapterNavigation(ownerId,api[1]));return;}
      if(api.length===4&&api[2]==='chapter-navigation'&&api[3]==='draft'&&method==='POST'){status=202;const result=await navigationDrafts.enqueue(ownerId,api[1],await json());queue.wake();sendJson(response,status,result);return;}
      if(api.length===3&&api[2]==='chapter-navigation'&&method==='PATCH'){status=200;sendJson(response,status,await stories.configureChapterNavigation(ownerId,api[1],await json()));return;}
      if(api.length===4&&api[2]==='chapter-navigation'&&api[3]==='undo'&&method==='POST'){status=200;sendJson(response,status,await stories.undoSegmentNavigation(ownerId,api[1],await json()));return;}
      if(api.length===4&&api[2]==='chapter-navigation'&&api[3]==='preview'&&method==='POST'){status=200;sendJson(response,status,await stories.previewSegmentNavigation(ownerId,api[1],await json()));return;}
      if(api.length===4&&api[2]==='chapter-navigation'&&api[3]==='confirm'&&method==='POST'){status=200;sendJson(response,status,await stories.confirmSegmentNavigation(ownerId,api[1],await json()));return;}
      if(api.length===3&&api[2]==='timeline'&&method==='GET'){status=200;sendJson(response,status,await stories.timeline(ownerId,api[1]));return;}
      if(api.length===3&&api[2]==='messages'&&method==='GET'){
        const limit=url.searchParams.get('limit');
        const before=url.searchParams.get('before')||'';
        const includeSummary=url.searchParams.get('include_summary')==='1';
        const head=includeSummary&&!before?await db.get(`SELECT s.current_revision_id,s.generation_epoch,s.updated_at,
          (SELECT GROUP_CONCAT(c.scope_key||':'||c.updated_at) FROM story_memory_derived_cache c WHERE c.story_id=s.id AND c.branch_id=s.current_branch_id) AS memory_revision
          FROM sessions s WHERE s.id=? AND s.owner_id=? AND s.deleted_at IS NULL`,[api[1],ownerId]):null;
        const etag=head?`"${createHash('sha256').update(JSON.stringify([1,ownerId,api[1],limit,head])).digest('hex')}"`:'';
        const cacheHeaders=etag?{etag,'cache-control':'private, no-cache',vary:'Cookie, Authorization'}:{};
        if(etag&&String(request.headers['if-none-match']||'').split(',').some(value=>value.trim()===etag)){
          status=304;sendEmpty(response,status,cacheHeaders);return;
        }
        const page=await stories.getMessagePage(ownerId,api[1],{limit,before,includeSummary});
        status=200;sendJson(response,status,page,page.story?.current_revision_id===head?.current_revision_id?cacheHeaders:{});return;
      }
      if(api.length===3&&api[2]==='assistant-request-preview'&&method==='POST'){status=200;sendJson(response,status,await queries.previewStoryAssistantRequest(ownerId,api[1],await json()));return;}
      if(api.length===3&&api[2]==='assistant-messages'&&method==='GET'){
        const result=await queries.storyAssistantMessages(ownerId,api[1],url.searchParams.get('limit'),url.searchParams.get('thread_id'));
        const fullMessages=Array.isArray(result.story?.state?.world?.messages)?result.story.state.world.messages:[];
        const story=result.story?{...result.story,message_count:fullMessages.length,state:{...result.story.state,world:{...result.story.state.world,messages:[]}}}:null;
        const {story:_internalStory,...payload}=result;
        status=200;sendJson(response,status,{...payload,story});return;
      }
      if(api.length===3&&api[2]==='assistant-messages'&&method==='POST'){const result=await queries.queueStoryAssistantMessage(ownerId,api[1],await json());queue.wake();status=202;sendJson(response,status,result);return;}
      if(api.length===3&&api[2]==='assistant-messages'&&method==='DELETE'){
        const threadId=url.searchParams.get('thread_id')||'';
        const current=await stories.get(ownerId,api[1]);
        const story=await stories.edit(ownerId,api[1],{base_revision:current.revision,target:'assistant_clear',patch:{thread_id:threadId}});
        status=200;sendJson(response,status,{ok:true,story});return;
      }
      if(api.length===5&&api[2]==='assistant-messages'&&api[4]==='operations'&&method==='GET'){status=200;sendJson(response,status,await queries.storyAssistantOperations(ownerId,api[1],api[3]));return;}
      if(api.length===7&&api[2]==='assistant-messages'&&api[4]==='actions'&&api[6]==='retry'&&method==='POST'){const result=await queries.retryStoryAssistantCharacterGeneration(ownerId,api[1],api[3],api[5],await json());queue.wake();status=202;sendJson(response,status,result);return;}
      if(api.length===7&&api[2]==='assistant-messages'&&api[4]==='actions'&&api[6]==='preview'&&method==='POST'){status=200;sendJson(response,status,await queries.previewStoryAssistantAction(ownerId,api[1],api[3],api[5],await json()));return;}
      if(api.length===6&&api[2]==='assistant-messages'&&api[4]==='actions'&&method==='POST'){const result=await queries.applyStoryAssistantAction(ownerId,api[1],api[3],api[5],await json());if(result.job_id)queue.wake();status=result.job_id?202:200;sendJson(response,status,result);return;}
      if(api.length===3&&api[2]==='turns'&&method==='POST'){
        const result=await stories.queueTurn(ownerId,api[1],await json());queue.wake();status=202;sendJson(response,status,result);return;
      }
      if(api.length===3&&api[2]==='character-transfer'&&(method==='GET'||method==='POST')){
        const result=method==='GET'?await stories.transferOptions(ownerId,api[1]):await stories.transferCharacters(ownerId,api[1],await json());
        status=200;sendJson(response,status,result);return;
      }
      if(api.length===3&&api[2]==='source-shift'&&method==='POST'){
        const result=await stories.shiftSource(ownerId,api[1],await json());
        status=200;sendJson(response,status,result);return;
      }
      if(api.length===3&&api[2]==='source-map'&&method==='GET'){
        const story=await stories.get(ownerId,api[1]);const cursor=story.state.cursor;
        const advanced=url.searchParams.get('advance_policy')==='codepoints';
        const source=await stories.sourceContext(ownerId,story,advanced?'codepoints':'auto',{
          window:cursor.active_window || (cursor.chapter_end ? cursor.last_consumed_window : null),authorView:true
        });
        const current=source.window;
        const range=current?.consumption_range;
        const ranges=[...(range?[{...range,kind:advanced?'model':'current'}]:[]),...source.lookahead.map((item)=>({...item,kind:'preview'}))];
        if(source.continuation)ranges.push({...source.continuation.consumption_range,kind:'model'});
        if (url.searchParams.has('display_size')) {
          const size=Number(url.searchParams.get('display_size'));
          const chapterIndex=Number(url.searchParams.get('display_chapter')??range?.chapter_index??cursor.chapter_index);
          const offset=Number(url.searchParams.get('display_offset')??range?.start??cursor.next_offset??0);
          const direction=url.searchParams.get('display_direction')??'forward';
          if (!Number.isSafeInteger(size)||size<100||size>12000||!Number.isSafeInteger(chapterIndex)||chapterIndex<0||!Number.isSafeInteger(offset)||offset<0||!['forward','backward'].includes(direction))
            throw new HttpError(416,'source_display_range_invalid','原文显示窗口范围无效。');
          const page=await documents.readSourcePage(ownerId,story.document_id,story.state.source_binding.document_revision,{chapterIndex,offset,size,backward:direction==='backward'});
          const chapters=page.chapters.map(chapter=>{
            const marks = kind => ranges.filter(item=>Number(item.chapter_index)===chapter.chapter_index&&item.kind===kind)
              .map(item=>({start:item.start-chapter.start,end:item.end-chapter.start}));
            return {...chapter,current_ranges:marks('current'),preview_ranges:marks('preview'),model_ranges:marks('model')};
          });
          status=200;sendJson(response,status,{story_id:story.id,story_revision:story.revision,chapters,model_window:range?{range}:null,
            display:{start:page.start,end:page.end,previous:page.previous,next:page.next,size}});return;
        }
        const indices=[...new Set(ranges.map((item)=>Number(item.chapter_index)))];const chapters=[];
        for(const index of indices){
          const chapter=await db.get('SELECT id,codepoint_length FROM chapters WHERE document_id=? AND source_revision=? AND chapter_index=?',[story.document_id,story.state.source_binding.document_revision,index]);
          if(!chapter)continue;
          const chapterRanges=ranges.filter(item=>Number(item.chapter_index)===index);
          chapters.push({...await documents.getChapterText(ownerId,chapter.id,0,chapter.codepoint_length),
            current_ranges:chapterRanges.filter(item=>item.kind==='current'),preview_ranges:chapterRanges.filter(item=>item.kind==='preview'),model_ranges:chapterRanges.filter(item=>item.kind==='model')});
        }
        status=200;sendJson(response,status,{story_id:story.id,story_revision:story.revision,chapters,model_window:current?{range,text:current.text}:null});return;
      }
      if(api.length===3&&api[2]==='prefetch'&&method==='POST'){
        const result=await storyPrefetch.enqueue(ownerId,{...await json(),session_id:api[1]});queue.wake();status=202;sendJson(response,status,result);return;
      }
      if(api.length===4&&api[2]==='turns'&&method==='GET'){status=200;sendJson(response,status,await stories.turnReceipt(ownerId,api[1],api[3]));return;}
      if(api.length===3&&api[2]==='navigation'&&method==='POST'){
        const body=await json();
        if(body.action!=null&&!['jump','next_chapter'].includes(body.action))throw new HttpError(400,'navigation_action_invalid','章节操作必须是 jump 或 next_chapter。');
        const navigated=body.action==='next_chapter'
          ? await stories.nextChapter(ownerId,api[1],body)
          : await stories.navigate(ownerId,api[1],body);
        status=200;sendJson(response,status,navigated);
        return;
      }
      if(api.length===3&&api[2]==='checkpoints'&&method==='GET'){status=200;sendJson(response,status,await stories.listCheckpoints(ownerId,api[1]));return;}
      if(api.length===3&&api[2]==='checkpoints'&&method==='POST'){const created=await stories.createCheckpoint(ownerId,api[1],await json());status=created.replayed?200:201;sendJson(response,status,created);return;}
      if(api.length===4&&api[2]==='checkpoints'&&method==='PATCH'){status=200;sendJson(response,status,await stories.renameCheckpoint(ownerId,api[1],api[3],await json()));return;}
      if(api.length===4&&api[2]==='checkpoints'&&method==='DELETE'){status=200;sendJson(response,status,await stories.deleteCheckpoint(ownerId,api[1],api[3],await json()));return;}
      if(api.length===5&&api[2]==='checkpoints'&&api[4]==='restore'&&method==='POST'){status=200;sendJson(response,status,await stories.restoreCheckpoint(ownerId,api[1],api[3],await json()));return;}
      if(api.length===3&&api[2]==='redo'&&method==='POST'){
        const restored=await stories.redoTurn(ownerId,api[1],await json());
        status=200;sendJson(response,status,{id:restored.id,revision:restored.revision});return;
      }
      if(api.length===3&&api[2]==='undo'&&method==='POST'){
        const restored=await stories.undoTurn(ownerId,api[1],await json().catch(()=>({})));
        status=200;sendJson(response,status,url.searchParams.get('compact')==='1'?{id:restored.id,revision:restored.revision}:restored);return;
      }
      if(api.length===3&&api[2]==='edits'&&method==='POST'){status=200;sendJson(response,status,await stories.edit(ownerId,api[1],await json()));return;}
    }
    if(api[0]==='connections'){
      if(api.length===1&&method==='GET'){
        const rows=await connections.list(ownerId);
        const active=await db.get("SELECT value_json FROM preferences WHERE owner_id=? AND key='active_connection_id'",[ownerId]);
        const activeId=active?JSON.parse(active.value_json):'';
        const effective=rows.find(row=>row.enabled&&row.id===activeId)?.id || rows.find(row=>row.enabled)?.id;
        const defaults=await connections.generationDefaults(ownerId,url.searchParams.get('workspace_id'));
        status=200;sendJson(response,status,rows.map((row)=>({...row,active:row.id===activeId,story_default:row.id===(defaults.chat||effective),generation_custom:row.id===defaults.custom})));return;
      }
      if(api.length===3&&api[1]==='generation'&&api[2]==='default'&&method==='PATCH'){
        const {connection_id:id}=await json();
        if(typeof id!=='string')throw new HttpError(400,'invalid_connection','请选择连接。');
        if(id)await connections.snapshot(ownerId,id,'chat');
        await db.run("INSERT INTO preferences(owner_id,key,value_json,revision,updated_at) VALUES(?,'generation_connection_id',?,1,?) ON CONFLICT(owner_id,key) DO UPDATE SET value_json=excluded.value_json,revision=preferences.revision+1,updated_at=excluded.updated_at",[ownerId,JSON.stringify(id),new Date().toISOString()]);
        status=200;sendJson(response,status,{saved:true});return;
      }
      if(api.length===1&&method==='POST'){status=201;sendJson(response,status,await connections.save(ownerId,await json()));return;}
      if(api.length===2&&api[1]==='import-local'&&method==='POST'){
        const imported=await connections.importGodotConnections(ownerId);status=200;sendJson(response,status,publicConnectionFromResult(imported));return;
      }
      if(api.length===2&&method==='PATCH'){
        const body=await json();
        if(body.active===true){await connections.setActive(ownerId,api[1]);status=200;sendJson(response,status,{id:api[1],active:true});return;}
        status=200;sendJson(response,status,await connections.save(ownerId,body,api[1],body.base_revision));return;
      }
      if(api.length===2&&method==='DELETE'){await connections.delete(ownerId,api[1]);status=204;sendEmpty(response,status);return;}
      if(api.length===3&&api[2]==='test'&&method==='POST'){
        const snapshot=await connections.snapshot(ownerId,api[1],'connection_test');
        const job=await jobs.enqueue(ownerId,'connection_test',`connection:${api[1]}`,String((await json()).request_id||randomUUID()),{connection_snapshot:snapshot});
        queue.wake();status=202;sendJson(response,status,{job_id:job.id,status:job.status});return;
      }
    }
    if(api[0]==='story-styles'&&api.length===1){
      if (method === 'GET' || method === 'PUT') {
        const data = method === 'GET' ? await getStoryStyles(db,ownerId) : await saveStoryStyle(db,ownerId,await json());
        if (url.searchParams.get('view') === 'titles') {
          const editId = method === 'GET' ? url.searchParams.get('edit') : data.changed_id;
          data.items = data.items.map(({id,name,text}) => id === editId ? {id,name,text} : {id,name});
        }
        status=200; sendJson(response,status,data); return;
      }
    }
    if(api[0]==='prompts'&&api.length===1){
      if(method==='GET'){status=200;sendJson(response,status,await provider.prompts.get(ownerId));return;}
      if(method==='PUT'){status=200;sendJson(response,status,await provider.prompts.save(ownerId,await json()));return;}
    }
    if(api[0]==='preferences'){
      if(method==='GET'){const rows=await db.all('SELECT key,value_json,revision,updated_at FROM preferences WHERE owner_id=? AND key<>? ORDER BY key',[ownerId,STYLE_KEY]);status=200;sendJson(response,status,Object.fromEntries(rows.map((row)=>[row.key,{value:JSON.parse(row.value_json),revision:row.revision,updated_at:row.updated_at}])));return;}
      if(method==='PATCH'){
        const body=await json();
        for(const [key,value]of Object.entries(body)){
          if(!['active_connection_id','theme','font_size','layout','system_prompt','history_turns','context_budget_tokens','advance_mode'].includes(key))throw new HttpError(400,'preference_key_invalid',`不能修改偏好项 ${key}。`);
          if(key==='active_connection_id'&&value)await connections.setActive(ownerId,String(value));
          else await db.run(`INSERT INTO preferences(owner_id,key,value_json,revision,updated_at) VALUES(?,?,?,1,?) ON CONFLICT(owner_id,key) DO UPDATE SET value_json=excluded.value_json,revision=preferences.revision+1,updated_at=excluded.updated_at`,[ownerId,key,JSON.stringify(value),new Date().toISOString()]);
        }
        status=200;sendJson(response,status,{saved:Object.keys(body)});return;
      }
    }
    if(api[0]==='conversations'){
      if(api.length===1&&method==='GET'){status=200;sendJson(response,status,await queries.listConversations(ownerId,url.searchParams.get('workspace_id')));return;}
      if(api.length===1&&method==='POST'){const body=await json();status=201;sendJson(response,status,await queries.createConversation(ownerId,body.workspace_id,body.title));return;}
      if(api.length===7&&api[2]==='messages'&&api[4]==='actions'&&api[6]==='preview'&&method==='POST'){
        const body=await json();
        status=200;sendJson(response,status,await queries.previewArchiveAction(ownerId,api[1],api[3],api[5],String(body.story_id||'')));return;
      }
      if(api.length===6&&api[2]==='messages'&&api[4]==='actions'&&method==='POST'){
        const body=await json();
        status=200;sendJson(response,status,await queries.applyArchiveAction(ownerId,api[1],api[3],api[5],String(body.story_id||'')));return;
      }
      if(api.length===2&&method==='PATCH'){
        const body=await json();
        if(body.archived!=null){await queries.archiveConversation(ownerId,api[1],Boolean(body.archived));status=200;sendJson(response,status,{id:api[1],archived:Boolean(body.archived)});return;}
        status=200;sendJson(response,status,await queries.renameConversation(ownerId,api[1],body.title));return;
      }
      if(api.length===3&&api[2]==='messages'&&method==='GET'){status=200;sendJson(response,status,await queries.messages(ownerId,api[1],url.searchParams.get('limit')));return;}
      if(api.length===3&&api[2]==='messages'&&method==='POST'){
        const result=await queries.queueMessage(ownerId,api[1],await json());queue.wake();status=202;sendJson(response,status,result);return;
      }
    }
    if(api[0]==='queries'&&method==='POST'){
      const body=await json();
      let conversationId=body.conversation_id;
      if(!conversationId){
        const conversation=await queries.createConversation(ownerId,body.workspace_id,body.title||'新对话');
        conversationId=conversation.id;
      }
      const result=await queries.queueMessage(ownerId,conversationId,{...body,content:body.question||body.content});queue.wake();status=202;sendJson(response,status,result);return;
    }
    if(api[0]==='usage'&&method==='GET'){
      const [summary,records,attempts]=await Promise.all([
        queries.summary(ownerId),
        db.all('SELECT purpose,provider,model,usage_json,created_at FROM usage_records WHERE owner_id=? ORDER BY created_at DESC LIMIT 200',[ownerId]),
        db.all(`SELECT a.id,a.purpose,a.provider,a.model,a.status,a.started_at,a.finished_at,a.diagnostics_json,u.usage_json
          FROM provider_attempts a LEFT JOIN usage_records u ON u.attempt_id=a.id
          WHERE a.owner_id=? ORDER BY a.started_at DESC LIMIT 200`,[ownerId])
      ]);
      const publicRecords=records.map(({usage_json,...item})=>({...item,usage:publicUsage(usage_json)}));
      const publicAttempts=attempts.map(({diagnostics_json,usage_json,...item})=>({...item,diagnostics:JSON.parse(diagnostics_json||'{}'),usage:publicUsage(usage_json)}));
      status=200;sendJson(response,status,{summary,records:publicRecords,attempts:publicAttempts});return;
    }
    if(api[0]==='jobs'&&api.length===2&&method==='GET'){status=200;sendJson(response,status,await jobs.get(ownerId,api[1]));return;}
    if(api[0]==='jobs'&&api.length===3&&api[2]==='cancel'&&method==='POST'){const result=await jobs.requestCancel(ownerId,api[1]);status=202;sendJson(response,status,{id:result.id,status:result.status,cancel_requested:Boolean(result.cancel_requested)});return;}
    if(api[0]==='jobs'&&api.length===3&&api[2]==='retry'&&method==='POST'){const body=await json();const result=await jobs.retry(ownerId,api[1],Boolean(body.acknowledge_duplicate_charge),{allowCancelled:Boolean(body.allow_cancelled)});queue.wake();status=202;sendJson(response,status,{id:result.id,status:result.status});return;}
    if(api[0]==='events'&&method==='GET'){
      const requestedCursor=Number(request.headers['last-event-id']||url.searchParams.get('after')||0);
      const cursor=Number.isSafeInteger(requestedCursor)&&requestedCursor>0?requestedCursor:0;
      let last=cursor;
      let replaying=true;
      const buffered=[];
      const listener=(event)=>{
        if(event.owner_id!==ownerId||Number(event.event_id||0)<=last)return;
        if(replaying){buffered.push(event);return;}
        last=Number(event.event_id);
        response.write(`id: ${last}\nevent: ${event.event_type}\ndata: ${JSON.stringify({job_id:event.job_id,...event.payload})}\n\n`);
      };
      jobs.on('event',listener);
      let initial;
      try{initial=await jobs.getEvents(ownerId,cursor);}catch(error){jobs.off('event',listener);throw error;}
      status=200;
      response.writeHead(status,{'content-type':'text/event-stream; charset=utf-8','cache-control':'no-cache, no-transform','connection':'keep-alive','x-accel-buffering':'no'});
      if(initial.reset){jobs.off('event',listener);response.write('event: reset\ndata: {"refresh":true}\n\n');response.end();return;}
      keepOpen=true;
      for(const event of initial.events){last=Number(event.event_id);response.write(`id: ${last}\nevent: ${event.event_type}\ndata: ${JSON.stringify({job_id:event.job_id,...event.payload})}\n\n`);}
      replaying=false;
      buffered.sort((left,right)=>Number(left.event_id)-Number(right.event_id));
      for(const event of buffered)listener(event);
      const heartbeat=setInterval(()=>response.write(': heartbeat\n\n'),15000);
      response.on('close',()=>{clearInterval(heartbeat);jobs.off('event',listener);});
      return;
    }
    throw new HttpError(404,'not_found','接口不存在。');
  }catch(error){
    if(error.code==='ENOSPC'||error.code==='SQLITE_FULL'||error.message==='database or disk is full')
      error=new HttpError(507,'storage_full','服务器存储空间不足，写入失败。');
    status=Number.isInteger(error.status)?error.status:500;
    if(!response.headersSent)sendJson(response,status,errorPayload(error,requestId));
    else response.destroy();
  }finally{
    if(!keepOpen&&!response.writableEnded&&response.headersSent)response.end();
    process.stdout.write(JSON.stringify({requestId,method:request.method,path:request.url?.split('?')[0]||'/',status,duration_ms:Date.now()-started})+'\n');
  }
}


if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  if(!['127.0.0.1','::1','localhost'].includes(config.host)||config.publicOrigin||config.trustedProxy)throw new Error('Password-free mode only supports direct loopback access; do not configure a public origin or trusted proxy.');
  const runtime=await createRuntime(config);
  runtime.server.once('error',(error)=>{
    if (error.code!=='EADDRINUSE') throw error;
    console.error('端口 '+config.port+' 已被占用。请先检查穿书是否已经启动，或设置 CHUANSHU_WEB_PORT 后重试。');
    process.exit(1);
  });
  runtime.server.listen(config.port,config.host,async()=>{
    const host=config.host==='::1'?'[::1]':config.host;
    const address='http://'+host+':'+runtime.server.address().port;
    console.log('穿书网页版运行于 '+address+'，数据位于 '+config.dataDir);
    if (process.platform==='win32' && process.argv.includes('--open') && process.env.CHUANSHU_WEB_NO_BROWSER!=='1') {
      const {spawn}=await import('node:child_process');
      const explorer=path.join(process.env.SystemRoot || 'C:\\Windows','explorer.exe');
      const opener=spawn(explorer,[address],{stdio:'ignore',windowsHide:true});
      opener.on('error',()=>console.log('请在浏览器中打开 '+address));
      opener.unref();
    }
  });
  const stop=async()=>{
    runtime.server.close();
    await runtime.db.checkpoint().catch(()=>{});
    await runtime.db.close().catch(()=>{});
    process.exit(0);
  };
  process.on('SIGINT',stop);
  process.on('SIGTERM',stop);
}
