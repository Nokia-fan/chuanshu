import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export function isWithinDirectory(root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

export function safeTemporaryRoot(value) {
  const resolved = path.resolve(value);
  // On Windows and macOS the OS temp directory may be on a different drive or under /var/folders.
  const platformTemp = path.resolve(os.tmpdir());
  if (resolved === platformTemp && /^(tmp|temp|t)$/i.test(path.basename(resolved))) return resolved;
  if (!isWithinDirectory('/tmp', resolved) && !isWithinDirectory(path.join(os.homedir(), '.hermes/cache/scratch'), resolved)) throw Error('Unsafe temporary path');
  return resolved;
}

const CONFIG_ENVIRONMENT_KEYS = [
  'CHUANSHU_WEB_DATA_DIR',
  'CHUANSHU_WEB_HOST',
  'CHUANSHU_WEB_PORT',
  'CHUANSHU_WEB_PUBLIC_ORIGIN',
  'CHUANSHU_WEB_TRUSTED_PROXY',
  'CHUANSHU_WEB_SECURE_COOKIES',
  'CHUANSHU_WEB_MAX_BUNDLE_BYTES',
];

export async function createEvidenceDirectory() {
  const requested = process.env.CHUANSHU_TEST_OUTPUT_DIR;
  const temporaryRoot = safeTemporaryRoot(os.tmpdir());
  const root = path.resolve(requested || temporaryRoot);
  if (!isWithinDirectory(temporaryRoot, root)) throw new Error(`Evidence must be within ${temporaryRoot}`);
  await mkdir(root, { recursive: true, mode: 0o700 });
  return await mkdtemp(path.join(root, `chuanshu-browser-${process.pid}-`));
}

export async function startBrowserTestRuntime() {
  const root = safeTemporaryRoot(os.tmpdir());
  const dataDir = await mkdtemp(path.join(root, 'chuanshu-browser-data-'));
  if (!isWithinDirectory(root, dataDir)) throw new Error('Temporary database root failed its isolation guard.');

  const previousEnvironment = new Map(CONFIG_ENVIRONMENT_KEYS.map((key) => [key, process.env[key]]));
  process.env.CHUANSHU_WEB_DATA_DIR = dataDir;
  process.env.CHUANSHU_WEB_HOST = '127.0.0.1';
  process.env.CHUANSHU_WEB_PORT = '0';
  process.env.CHUANSHU_WEB_MAX_BUNDLE_BYTES = String(1024 * 1024);
  delete process.env.CHUANSHU_WEB_PUBLIC_ORIGIN;
  delete process.env.CHUANSHU_WEB_TRUSTED_PROXY;
  delete process.env.CHUANSHU_WEB_SECURE_COOKIES;

  let runtime;
  let cleaned = false;
  const restoreEnvironment = () => {
    for (const [key, value] of previousEnvironment) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };

  try {
    const { createRuntime } = await import('../../../server.mjs');
    const runtimeConfig = {
      host: '127.0.0.1', port: 0, dataDir,
      databasePath: path.join(dataDir, 'chuanshu.sqlite'),
      blobDir: path.join(dataDir, 'blobs'), tempDir: path.join(dataDir, 'tmp'),
      secretKeyPath: path.join(dataDir, 'secret.key'),
      publicOrigin: '', trustedProxy: false, secureCookies: false,
      maxJsonBytes: 4 * 1024 * 1024, maxDocumentBytes: 8 * 1024 * 1024,
      maxBundleBytes: 1024 * 1024, maxBundleManifestBytes: 1024 * 1024,
      maxUrlRedirects: 1, urlTimeoutMs: 1000,
    };
    runtime = await createRuntime(runtimeConfig);
    await new Promise((resolve, reject) => {
      runtime.server.once('listening', resolve);
      runtime.server.once('error', reject);
      runtime.server.listen(0, '127.0.0.1');
    });
  } catch (error) {
    await runtime?.db.close().catch(() => {});
    await rm(dataDir, { recursive: true, force: true });
    restoreEnvironment();
    throw error;
  }

  const baseUrl = `http://127.0.0.1:${runtime.server.address().port}`;
  return {
    runtime,
    dataDir,
    baseUrl,
    async cleanup() {
      if (cleaned) return;
      cleaned = true;
      await new Promise((resolve) => runtime.server.close(() => resolve())).catch(() => {});
      await runtime.db.checkpoint().catch(() => {});
      await runtime.db.close().catch(() => {});
      await rm(dataDir, { recursive: true, force: true });
      restoreEnvironment();
    },
  };
}

export function completeSyntheticCharacterCandidate() {
  return {
    candidates: [{
      logical_key: 'character:browser-aqing',
      character: {
        cardVersion: 2,
        schemaVersion: 'rumu-parity-v1',
        fixed: {
          name: '阿青', gender: '女', role: '旅人',
          description: '待人温和，做事细心。',
          background: '来自旧城的旅人。', firstMessage: '',
          age: '青年', mbti: 'ISFJ', personalityKeywords: ['细心'],
          identityKeywords: ['旅人'], hairColor: '黑色',
          appearance: '眉眼清秀，神情专注。', body: '身形匀称，站姿端正。',
        },
        temporary: {
          location: { path: ['旧城', '窗边'] }, present: true,
          behavior: '查看旧车票', expression: '专注', expressionKey: 'neutral',
          psychology: '寻找线索', pose: { upper: '手持车票', lower: '站立' },
          holdingItem: '旧车票', effects: [], scheduleExceptions: [],
        },
        variable: {
          hairStyle: '齐肩直发',
          clothing: {
            underwear: '未穿戴', underpants: '未穿戴', top: '素色上衣',
            bottom: '深色长裤', outerwear: '未穿戴', socks: '未穿戴',
            shoes: '布鞋', other: '未佩戴',
          },
          attitude: '愿意交流',
          relationship: { affection: 0, trust: 0, familiarity: 0 },
          intimacy: { sexualStatus: '尚未建立相关记录', totalCount: 0, partnerCounts: [] },
          memories: [], socialIdentity: '旅人',
          residentLocation: { path: ['旧城', '旅店'] },
          effects: [], sceneActivity: '', development: [],
        },
        extra: {},
      },
      citations: [
        { id: 'C1', source_id: 'S1', quote: '阿青站在窗边' },
        { id: 'C2', source_id: 'S1', quote: '阿青站在窗边，手里握着一张旧车票。' },
      ],
      field_evidence: [
        { field: 'fixed.name', citation_ids: ['C1'] },
        { field: 'fixed.role', citation_ids: ['C2'] },
      ],
      initial_fields: [{ field: 'variable.intimacy.sexualStatus', rationale: '新实例初始值，不代表原作经历。' }],
      inferred_fields: [
        { field: "fixed.age", rationale: "年龄推定：根据独自持票出行的旅人身份与当前场景，合成角色采用青年阶段；非原文明示具体年龄。", citation_ids: ["C1"] },
        { field: 'temporary.location', rationale: '根据当前原文场景补充实例地点。', citation_ids: ['C1'] },
        { field: 'variable.residentLocation', rationale: '为新实例设置可信常住地点。', citation_ids: ['C1'] },
      ],
      conflicts: [],
    }],
  };
}
