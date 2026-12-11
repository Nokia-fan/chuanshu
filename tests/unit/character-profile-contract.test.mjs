import test from 'node:test';
import assert from 'node:assert/strict';
import {
  REQUIRED_PROFILE_PATHS,
  isCreativeInferencePath,
  inspectCharacterCardMetaLanguage,
  inspectFixedCardMetaLanguage,
  inspectProfileCompleteness,
  missingCharacterProfile,
  normalizeExactNumericAge,
  validateCompleteProfile
} from '../../shared/domain/character-profile-contract.mjs';

test('new complete cards require one exact integer age and normalize its display', () => {
  for (const [input, expected] of [[22, '22岁'], ['22', '22岁'], ['22周岁', '22岁'], ['二十二岁', '22岁']]) {
    assert.equal(normalizeExactNumericAge(input), expected, String(input));
  }
  for (const value of ['', '中年', '大爷', '约22岁', '22岁左右', '18至22岁', '1000岁']) {
    const card = completeCard();
    card.fixed.age = value;
    const result = inspectProfileCompleteness(card, { mode: 'new_complete' });
    assert.equal(result.valid, false, value);
    assert.equal(result.issues.find((item) => item.path === 'fixed.age')?.code, value ? 'invalid_value' : 'missing', value);
  }
});

function completeCard() {
  return {
    fixed: {
      name: '林遥', gender: '女', role: '旅人', description: '耐心谨慎，习惯先观察再行动。',
      background: '正在寻找约好会合的朋友。', age: '22岁', mbti: 'ISTJ',
      personalityKeywords: ['耐心', '谨慎'], identityKeywords: ['旅人'], hairColor: '黑色',
      appearance: '鹅蛋脸，眉眼清秀。', body: '身形修长，比例匀称。', firstMessage: ''
    },
    temporary: {
      behavior: '在城门口等候', expression: '平静', expressionKey: 'neutral', psychology: '耐心',
      pose: { upper: '双臂自然放松', lower: '站在城门旁' }, holdingItem: '空手',
      location: { path: ['旧城', '城门'] }, effects: [], scheduleExceptions: []
    },
    variable: {
      hairStyle: '齐肩直发',
      clothing: {
        underwear: '中性内搭', underpants: '中性短裤', top: '浅色衬衫', bottom: '深色长裤',
        outerwear: '未穿戴', socks: '灰色短袜', shoes: '黑色布鞋', other: '未佩戴'
      },
      attitude: '愿意交谈', socialIdentity: '旧城旅人', residentLocation: { path: ['旧城', '旅店'] },
      relationship: { affection: 0, trust: 0, familiarity: 0 },
      intimacy: { sexualStatus: '', totalCount: 0, partnerCounts: [] },
      effects: [], memories: [], development: []
    }
  };
}

test('exports required paths and accepts a complete profile with empty optional records', () => {
  const card = completeCard();
  assert.ok(REQUIRED_PROFILE_PATHS.includes('fixed.body'));
  assert.ok(REQUIRED_PROFILE_PATHS.includes('variable.clothing.other'));
  assert.deepEqual(missingCharacterProfile(card), []);
  assert.deepEqual(validateCompleteProfile(card), { valid: true, missing: [] });
});

test('reports a single missing body field without changing the card', () => {
  const card = completeCard();
  delete card.fixed.body;
  const before = structuredClone(card);

  assert.deepEqual(missingCharacterProfile(card), ['fixed.body']);
  assert.deepEqual(inspectProfileCompleteness(card).issues, [{ path: 'fixed.body', code: 'missing', excerpt: '' }]);
  assert.deepEqual(card, before);
});

test('rejects blank and placeholder required fields while allowing explicit unworn layers and empty-handed status', () => {
  const card = completeCard();
  card.fixed.age = '待补充';
  card.fixed.identityKeywords = [];
  card.temporary.behavior = '未知';
  card.temporary.holdingItem = '无';
  card.variable.clothing.top = '未设定';

  assert.deepEqual(missingCharacterProfile(card), [
    'fixed.age', 'fixed.identityKeywords', 'variable.clothing.top', 'temporary.behavior', 'temporary.holdingItem'
  ]);

  const neutral = completeCard();
  neutral.variable.clothing.top = '未穿戴';
  neutral.variable.clothing.bottom = '未穿戴';
  neutral.variable.clothing.other = '未佩戴';
  neutral.temporary.holdingItem = '空手';
  assert.deepEqual(missingCharacterProfile(neutral), []);
});

test('inspects normalized whole-value placeholders without rejecting authored text that explains an inference', () => {
  const card = completeCard();
  const placeholders = [
    '原文未提供', '原文中未提及', '暂无相关信息', '待后续补充', '书中没有说明', '未提供相关信息', '暂无描述', '需用户补充', '根据后续剧情确定',
    '未设定', '未知', '不详', '待补充', '暂无', '（ 原 文 未 提 供！！！ ）', '（ 暂 无 相 关 信 息！！！ ）', '待 后续补充。'
  ];
  for (const value of placeholders) {
    card.fixed.description = value;
    const result = inspectProfileCompleteness(card, { mode: 'new_complete' });
    const issue = result.issues.find((item) => item.path === 'fixed.description');
    assert.equal(result.valid, false, value);
    assert.equal(issue?.code, 'placeholder', value);
    assert.equal(issue?.excerpt, value);
  }

  card.fixed.description = '原文未提及她的家世，因此这里补充为经营旧书店、习惯照料流浪猫的谨慎店主。';
  card.variable.intimacy.sexualStatus = '尚未建立相关记录';
  assert.equal(inspectProfileCompleteness(card, { mode: 'new_complete' }).valid, true);
});

test('rejects normalized placeholders in optional first messages and optional array text', () => {
  const cases = [
    ['fixed.firstMessage', '（ 原 文 未 提 供！！！ ）'],
    ['variable.memories.0', '待 后续补充。'],
    ['variable.memories.0.text', '（ 暂 无 相 关 信 息！！！ ）'],
    ['variable.development.0.summary', '原文未提供。']
  ];

  for (const [path, value] of cases) {
    const card = completeCard();
    if (path === 'fixed.firstMessage') card.fixed.firstMessage = value;
    else if (path === 'variable.memories.0') card.variable.memories = [value];
    else if (path === 'variable.memories.0.text') card.variable.memories = [{ text: value }];
    else card.variable.development = [{ kind: 'identity', summary: value }];

    const issue = inspectProfileCompleteness(card).issues.find((item) => item.path === path);
    assert.equal(issue?.code, 'placeholder', `${path}: ${value}`);
    assert.equal(issue?.excerpt, value);
  }
});

test('preserves empty optional text, empty arrays, and explicit array business states', () => {
  const card = completeCard();
  card.fixed.firstMessage = '';
  card.variable.memories = [];
  card.variable.development = [];
  card.temporary.effects = [{ id: 'effect-1', status: '未知', active: false, label: '已经结束' }];

  assert.deepEqual(missingCharacterProfile(card), []);

  card.fixed.firstMessage = '   ';
  assert.deepEqual(missingCharacterProfile(card), []);
});

test('dynamic false still requires fixed, clothing, relationship, and intimacy fields', () => {
  const card = completeCard();
  delete card.temporary;
  delete card.location;
  delete card.variable.attitude;
  delete card.variable.residentLocation;
  assert.deepEqual(missingCharacterProfile(card, { dynamic: false }), []);
  assert.ok(missingCharacterProfile(card).includes('temporary.behavior'));
  assert.ok(missingCharacterProfile(card).includes('location.path'));
});

test('accepts zero counts and blank sexual status without deriving counts from partner records', () => {
  const card = completeCard();
  card.variable.intimacy = { sexualStatus: '', partnerCounts: [{ name: '旧友', count: 2 }] };
  const before = structuredClone(card.variable.intimacy);

  assert.ok(missingCharacterProfile(card).includes('variable.intimacy.totalCount'));
  assert.deepEqual(card.variable.intimacy, before);

  card.variable.intimacy.totalCount = 0;
  assert.deepEqual(missingCharacterProfile(card), []);
});

test('requires meaningful sexual status only for new complete profiles and requires social identity', () => {
  const card = completeCard();
  const strict = inspectProfileCompleteness(card, { mode: 'new_complete' });
  assert.deepEqual(strict.issues.filter((item) => item.path === 'variable.intimacy.sexualStatus'), [
    { path: 'variable.intimacy.sexualStatus', code: 'missing', excerpt: '' }
  ]);

  for (const mode of ['refresh_existing', 'legacy_read', 'manual_edit']) {
    assert.equal(inspectProfileCompleteness(card, { mode }).valid, true, mode);
  }

  card.variable.intimacy.sexualStatus = '尚未建立相关记录';
  assert.equal(inspectProfileCompleteness(card, { mode: 'new_complete' }).valid, true);
  card.variable.intimacy.sexualStatus = '根据后续剧情确定';
  assert.equal(inspectProfileCompleteness(card, { mode: 'new_complete' }).issues.find((item) => item.path === 'variable.intimacy.sexualStatus')?.code, 'placeholder');

  card.variable.intimacy.sexualStatus = '';
  delete card.variable.socialIdentity;
  const withoutSocialIdentity = inspectProfileCompleteness(card, { mode: 'new_complete' });
  assert.ok(withoutSocialIdentity.issues.some((item) => item.path === 'variable.socialIdentity' && item.code === 'missing'));
  assert.ok(REQUIRED_PROFILE_PATHS.includes('variable.socialIdentity'));
});

test('validates intimacy and relationship structure without treating zero as missing', () => {
  const card = completeCard();
  card.variable.relationship = { affection: -101, trust: 0, familiarity: 101 };
  card.variable.intimacy = { sexualStatus: '未知', totalCount: -1, partnerCounts: [{}] };

  assert.deepEqual(missingCharacterProfile(card), [
    'variable.relationship.affection', 'variable.relationship.familiarity', 'variable.intimacy.sexualStatus',
    'variable.intimacy.totalCount', 'variable.intimacy.partnerCounts'
  ]);
});

test('requires a nonempty location path from either supported location slot', () => {
  const card = completeCard();
  card.temporary.location.path = [];
  assert.deepEqual(missingCharacterProfile(card), ['location.path']);

  delete card.temporary.location;
  card.location = { path: ['学院', '教室'] };
  assert.deepEqual(missingCharacterProfile(card), []);
});

test('allows creative profile, outfit, location, and social identity paths but blocks identity and historical facts', () => {
  for (const path of [
    'fixed.gender', 'fixed.role', 'fixed.personalityKeywords', 'fixed.identityKeywords', 'fixed.body',
    'temporary.expression', 'temporary.pose.upper', 'temporary.holdingItem', 'variable.hairStyle',
    'variable.clothing', 'temporary.pose', 'variable.clothing.top', 'variable.attitude', 'variable.socialIdentity', 'variable.residentLocation',
    'location.path', 'temporary.location.path', 'variable.intimacy.sexualStatus', 'variable.intimacy.totalCount', 'variable.intimacy.partnerCounts'
  ]) assert.equal(isCreativeInferencePath(path), true, path);

  for (const path of [
    'fixed.name', 'fixed.firstMessage', 'variable.relationship.affection',
    'variable.memories', 'variable.effects', 'temporary.effects',
    'variable.development', 'variable.clothing.customLayer', '', null
  ]) assert.equal(isCreativeInferencePath(path), false, String(path));
});

test('optional first message and empty fact arrays do not require invented content', () => {
  const card = completeCard();
  card.fixed.firstMessage = '';
  card.variable.memories = [];
  card.variable.development = [];
  card.variable.effects = [];
  assert.deepEqual(missingCharacterProfile(card), []);

  card.variable.memories = '不是数组';
  assert.deepEqual(missingCharacterProfile(card), ['variable.memories']);
});

test('source notes stay outside fixed profile values', () => {
  const fixedTextFields = [
    'name', 'gender', 'role', 'description', 'background', 'age', 'mbti', 'hairColor',
    'appearance', 'body', 'firstMessage'
  ];
  for (const field of fixedTextFields) {
    const card = completeCard();
    card.fixed[field] = '推测她在这一幕之后会离开旧城。';
    assert.equal(inspectFixedCardMetaLanguage(card).valid, false, field);
    assert.equal(inspectFixedCardMetaLanguage(card).issues[0].path, `fixed.${field}`, field);
  }
  for (const field of ['personalityKeywords', 'identityKeywords']) {
    const card = completeCard();
    card.fixed[field] = ['推测形成的词条'];
    assert.equal(inspectFixedCardMetaLanguage(card).valid, false, field);
    assert.equal(inspectFixedCardMetaLanguage(card).issues[0].path, `fixed.${field}.0`, field);
  }
});

test('source notes are rejected anywhere in generated character-card field values', () => {
  const cases = [
    ['temporary.behavior', (card) => { card.temporary.behavior = '推测她正在等候朋友。'; }],
    ['variable.memories.0', (card) => { card.variable.memories = ['这是一条推断记忆。']; }],
    ['variable.clothing.top', (card) => { card.variable.clothing.top = '推定款式的外套'; }],
  ];
  for (const [expectedPath, mutate] of cases) {
    const card = completeCard();
    mutate(card);
    const result = inspectCharacterCardMetaLanguage(card);
    assert.equal(result.valid, false, expectedPath);
    assert.equal(result.issues[0].path, expectedPath);
    assert.equal(result.issues[0].code, 'source_meta_in_value');
  }
});

test('explicit absence is normalized to empty hands or unworn items without inventing omitted clothes', async()=>{
  const {normalizeCharacterItemAbsence}=await import('../../shared/domain/character-profile-contract.mjs');
  const original={temporary:{holdingItem:'无'},variable:{clothing:{top:'无袖衫',other:'无',outerwear:'未穿',underpants:''}}};
  const result=normalizeCharacterItemAbsence(original);
  assert.equal(result.temporary.holdingItem,'空手');assert.equal(result.variable.clothing.other,'未佩戴');assert.equal(result.variable.clothing.outerwear,'未穿戴');assert.equal(result.variable.clothing.top,'无袖衫');assert.equal(result.variable.clothing.underpants,'');assert.equal(original.temporary.holdingItem,'无');
});
