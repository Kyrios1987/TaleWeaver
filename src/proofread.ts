// 校对：本地词库 + 规则（离线），供 ProofreadPanel 使用。
// 三项检查：错别字（易混词词典）/ 病句（重复虚词 + 冗余搭配）/ 设定集比对（设定使用情况）。

export type ProofKind = "typo" | "sentence" | "setting";

export interface ProofResult {
  kind: ProofKind;
  text: string; // 命中原文
  suggest: string; // 建议（错别字=正确写法、病句=改写提示、设定=说明）
  note?: string; // 说明
}

// 常见错别字 / 易混词（错误写法 → 正确写法）
const TYPO_DICT: { wrong: string; right: string }[] = [
  { wrong: "帐目", right: "账目" },
  { wrong: "按耐", right: "按捺" },
  { wrong: "安祥", right: "安详" },
  { wrong: "笔划", right: "笔画" },
  { wrong: "布署", right: "部署" },
  { wrong: "重迭", right: "重叠" },
  { wrong: "防碍", right: "妨碍" },
  { wrong: "幅射", right: "辐射" },
  { wrong: "后补", right: "候补" },
  { wrong: "既使", right: "即使" },
  { wrong: "即然", right: "既然" },
  { wrong: "急燥", right: "急躁" },
  { wrong: "峻工", right: "竣工" },
  { wrong: "连系", right: "联系" },
  { wrong: "门坎", right: "门槛" },
  { wrong: "善长", right: "擅长" },
  { wrong: "松驰", right: "松弛" },
  { wrong: "题纲", right: "提纲" },
  { wrong: "妥贴", right: "妥帖" },
  { wrong: "再接再励", right: "再接再厉" },
  { wrong: "震聋发聩", right: "振聋发聩" },
  { wrong: "针炙", right: "针灸" },
  { wrong: "座落", right: "坐落" },
  { wrong: "形像", right: "形象" },
  { wrong: "好象", right: "好像" },
  { wrong: "坐阵", right: "坐镇" },
  { wrong: "震憾", right: "震撼" },
  { wrong: "脉博", right: "脉搏" },
  { wrong: "凑和", right: "凑合" },
  { wrong: "迫不急待", right: "迫不及待" },
  { wrong: "穿流不息", right: "川流不息" },
  { wrong: "脍灸人口", right: "脍炙人口" },
  { wrong: "萎糜不振", right: "萎靡不振" },
  { wrong: "食不裹腹", right: "食不果腹" },
  { wrong: "一如继往", right: "一如既往" },
  { wrong: "暗然失色", right: "黯然失色" },
  { wrong: "按步就班", right: "按部就班" },
  { wrong: "白璧无暇", right: "白璧无瑕" },
  { wrong: "变本加利", right: "变本加厉" },
  { wrong: "病入膏盲", right: "病入膏肓" },
  { wrong: "不径而走", right: "不胫而走" },
  { wrong: "不落巢臼", right: "不落窠臼" },
  { wrong: "陈词烂调", right: "陈词滥调" },
  { wrong: "出类拔粹", right: "出类拔萃" },
  { wrong: "大才小用", right: "大材小用" },
  { wrong: "耳儒目染", right: "耳濡目染" },
  { wrong: "飞扬拔扈", right: "飞扬跋扈" },
  { wrong: "愤发图强", right: "奋发图强" },
  { wrong: "浮想连篇", right: "浮想联翩" },
  { wrong: "甘败下风", right: "甘拜下风" },
  { wrong: "各行其事", right: "各行其是" },
  { wrong: "功亏一溃", right: "功亏一篑" },
  { wrong: "汗流夹背", right: "汗流浃背" },
  { wrong: "黄梁美梦", right: "黄粱美梦" },
  { wrong: "娇揉造作", right: "矫揉造作" },
  { wrong: "金榜提名", right: "金榜题名" },
  { wrong: "苦心孤旨", right: "苦心孤诣" },
  { wrong: "烂竽充数", right: "滥竽充数" },
  { wrong: "留连忘返", right: "流连忘返" },
  { wrong: "莫齿难忘", right: "没齿难忘" },
  { wrong: "名不符实", right: "名不副实" },
  { wrong: "名列前矛", right: "名列前茅" },
  { wrong: "默守成规", right: "墨守成规" },
  { wrong: "凭心而论", right: "平心而论" },
  { wrong: "趋之若骛", right: "趋之若鹜" },
  { wrong: "人才倍出", right: "人才辈出" },
  { wrong: "如愿以尝", right: "如愿以偿" },
  { wrong: "世外桃园", right: "世外桃源" },
  { wrong: "手屈一指", right: "首屈一指" },
  { wrong: "谈笑风声", right: "谈笑风生" },
  { wrong: "挺而走险", right: "铤而走险" },
  { wrong: "委屈求全", right: "委曲求全" },
  { wrong: "闻名暇迩", right: "闻名遐迩" },
  { wrong: "消声匿迹", right: "销声匿迹" },
  { wrong: "诩诩如生", right: "栩栩如生" },
  { wrong: "渊远流长", right: "源远流长" },
  { wrong: "直接了当", right: "直截了当" },
  { wrong: "走头无路", right: "走投无路" },
  { wrong: "一如继往", right: "一如既往" },
];

// 常见冗余搭配（病句类）
const REDUNDANT: { pattern: string; note: string }[] = [
  { pattern: "大约", note: "「大约」常与「左右 / 上下」连用造成冗余，保留其一即可" },
  { pattern: "将近", note: "「将近」与「左右 / 上下」连用冗余，保留其一" },
  { pattern: "亲眼目睹", note: "「目睹」已含「亲眼」之意，删「亲眼」" },
  { pattern: "凯旋归来", note: "「凯旋」即胜利归来，删「归来」" },
  { pattern: "免费的赠品", note: "「赠品」本就是免费，删「免费的」" },
  { pattern: "悬殊很大", note: "「悬殊」已含「很大」之意，删「很大」" },
  { pattern: "至少以上", note: "「至少」与「以上」矛盾，二选一" },
  { pattern: "截止目前", note: "「截止」后接时间点；表「到现在」用「截至目前」" },
  { pattern: "莘莘学子们", note: "「莘莘」已表复数，删「们」" },
  { pattern: "各位朋友们", note: "「各位」与「们」重复，删其一" },
];

// 连续重复虚词（病句类）
const REPEAT_RE = /(的的|了了|是是|在在|和和|就就|都都|也也|被被|把把|与与|并并|等等等)/g;

export function scanTypos(text: string): ProofResult[] {
  const results: ProofResult[] = [];
  for (const { wrong, right } of TYPO_DICT) {
    let idx = text.indexOf(wrong);
    while (idx !== -1) {
      results.push({
        kind: "typo",
        text: wrong,
        suggest: right,
        note: `第 ${idx + 1} 字处，「${wrong}」疑似「${right}」`,
      });
      idx = text.indexOf(wrong, idx + wrong.length);
    }
  }
  return results;
}

export function scanSentences(text: string): ProofResult[] {
  const results: ProofResult[] = [];
  for (const { pattern, note } of REDUNDANT) {
    let idx = text.indexOf(pattern);
    while (idx !== -1) {
      results.push({ kind: "sentence", text: pattern, suggest: note, note: `第 ${idx + 1} 字处` });
      idx = text.indexOf(pattern, idx + pattern.length);
    }
  }
  let m: RegExpExecArray | null;
  REPEAT_RE.lastIndex = 0;
  while ((m = REPEAT_RE.exec(text)) !== null) {
    results.push({ kind: "sentence", text: m[1], suggest: "疑似重复，请检查是否多打了一个字", note: `第 ${m.index + 1} 字处` });
  }
  return results;
}

// 设定集比对：角色 / 设定名称在正文中的出现情况
export function scanSettingUsage(
  text: string,
  characters: { name: string; aliases?: { text: string }[] }[],
  settings: { name: string }[],
): ProofResult[] {
  const results: ProofResult[] = [];
  for (const c of characters) {
    const names = [c.name, ...(c.aliases ?? []).map((a) => a.text)].filter(Boolean);
    const used = names.filter((n) => text.includes(n));
    const total = used.length;
    if (total === 0) {
      results.push({ kind: "setting", text: c.name, suggest: "本章未提及该角色", note: "角色" });
    } else {
      results.push({ kind: "setting", text: c.name, suggest: `出现 ${total} 个称谓（${used.join("、")}）`, note: "角色" });
    }
  }
  for (const s of settings) {
    if (!s.name) continue;
    if (text.includes(s.name)) {
      results.push({ kind: "setting", text: s.name, suggest: "已提及", note: "设定" });
    } else {
      results.push({ kind: "setting", text: s.name, suggest: "本章未提及该设定", note: "设定" });
    }
  }
  return results;
}
