// Reconstruct historical chapter packages to exercise recovery and navigation of existing saves.
import { createRuntime as createWebRuntime } from '../../server.mjs';
import { ChapterPreparationService } from './retired-chapter-preparation.mjs';
import { PromptService } from './retired-prompts.mjs';
export async function createRuntime(config){
  const r=await createWebRuntime(config);
  r.provider.prompts=new PromptService(r.db);
  r.preparations=new ChapterPreparationService(r);
  r.queue.handlers.chapter_preparation=job=>r.preparations.execute(job);
  return r;
}
