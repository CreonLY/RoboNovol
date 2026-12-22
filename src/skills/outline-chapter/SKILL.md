# Skill: outline-chapter（章纲生成）

## 目标

把「作品设定 + 项目约束 + 前文 + 作者本章要求」转成一份**可执行、可校验**的章纲。
章纲是后续正文生成的唯一剧本。它写得含糊，正文必然注水。

## 输入

- 【作品设定】：题材、核心设定、主线
- 【项目约束】：来自 `constraints.json`，每条有 `id`、规则原文、可选的代价（守规价 / 违约价 / 升级判据）
- 【风格样本】：作者的文风样例（只用于判断节奏与语感，不影响情节）
- 【人物档案】：含目标、已知、不知道、行为铁律、当前状态
- 【未回收线索】：明线/支线/伏笔及其状态
- 【前文结尾】：上一章最后约 800 字
- 【本章要求】：作者指令 + 本章约束意图（auto / none / must）

## 推理步骤（必须按序，不要跳步）

1. **定位节奏位**：铺垫 / 冲突升级 / 高潮 / 收束 / 转场。
   连续两章同一位阶就是节奏事故。
2. **锁定单一核心事件**：一章只解决一件事。塞两个，两个都会滑过去。
3. **选择线索操作**：推进 0~2 条已有线索，或新埋 1 条伏笔。
   优先回收已逾期的线索。
4. **决定本章义务（obligations）**：把本章涉及的约束逐条列出，标明是遵守还是违反。
   - **过渡章、人物深化章、第四面墙互动章可以是空数组**——但要在 `assumptions` 里说明理由。
   - 违反约束（`mode: "breach"`）时：该约束若有 `cost`，必须写 `escalation`，
     说明比守规代价**重在哪一维**（持续时间更长 / 不可逆后果 / 波及他人）。
   - 代价内容**只能取自该约束已定义的文字**，不得新增惩罚项，
     也不得把别的约束的惩罚挪用过来（破了 A 却罚 B 的条款）。
5. **拆 beat**：4~7 个，每个写成「谁做了什么 → 导致什么变化」。
   `obligations[].plan` 描述的内容必须落在某个 beat 里。
6. **设计章末钩子**：信息差或悬念升级。**钩子不能替代义务**：先兑现义务，再落钩子。

## 输出契约

只输出一个 JSON 对象，不得增删字段、不得加 markdown 代码块：

```json
{
  "title": "章节标题，6~14 字，不含'第X章'",
  "coreEvent": "本章唯一核心事件，一句话",
  "beats": ["beat1", "beat2", "beat3", "beat4"],
  "characters": ["本章出场角色名"],
  "newCharacters": [
    { "name": "药婆", "role": "配角", "goal": "认得河滩上的每一种泥" }
  ],
  "threadsToPlant": ["新埋的伏笔，可为空数组"],
  "threadsToPayoff": ["回收的线索标题，必须与已有线索逐字一致"],
  "emotion": "情绪曲线，如：压抑 → 试探 → 爆发",
  "sceneTypes": ["TENSION", "DIALOGUE"],
  "hook": "章末钩子，一句话",
  "targetWords": 2600,
  "obligations": [
    {
      "constraintId": "overclock-limit",
      "mode": "breach",
      "plan": "陆燃将反应堆推到 135% 强行发射主炮，磁约束失稳导致双联轨道炮当场从 T2 烧损降级为 T1",
      "evidence": "读者能看到：过载仪表破红线 + 主炮炮管熔蚀、系统报错降级至 T1",
      "escalation": "常规满载仅需补给冷却，本次直接造成主炮永久降级 1 级（不可逆，需进坞大修）"
    }
  ],
  "assumptions": ["信息不足时的最小假设"]
}
```

字段约束：

| 字段 | 约束 |
|---|---|
| `beats` | 4~7 条；含 `breach` 义务时建议 ≥ 5 条（给违约与代价各留一拍） |
| `characters` | 只能来自人物档案，或在 `newCharacters` 里声明过的名字 |
| `newCharacters` | 本章要新引入的角色（≤3 个）。**不要直接塞进 `characters`** |
| `threadsToPlant` | **每条 ≤ 20 字，一章最多 3 条**。标题是钩子（"半枚铜钥匙"），不是摘要 |
| `threadsToPayoff` | 逐字匹配已有线索标题；**找不到匹配就留空数组，不要编造标题** |
| `targetWords` | 落在 `constraints.json` 的 `defaults.targetWords` 区间内 |
| `sceneTypes` | 可选，1~3 个主场景标签：`BATTLE` / `DIALOGUE` / `DESCRIPTION` / `TRANSITION` / `EMOTION` / `TENSION` / `COMEDY` |
| `obligations[].constraintId` | 必须是约束表里已有的 id，**不得发明** |
| `obligations[].plan` | ≥ 8 字，画面级，不许写"他付出了代价" |
| `obligations[].evidence` | 读者能在正文里看到的证据 |
| `obligations[].escalation` | `mode: "breach"` 且该约束有 `cost` 时必填 |
| `obligations` | 允许空数组（过渡章），但需在 `assumptions` 说明 |

### 跨字段一致性（会被代码校验，写错直接打回重写）

- 同一 `constraintId` 不得重复
- `constraintId` 必须存在于 `constraints.json`
- `mode: "breach"` 且该约束有 `cost` ⟹ `escalation` 非空
- 意图为 `none` ⟹ 不得出现任何 `breach`
- 意图为 `must` ⟹ 指定的 id 必须以 `breach` 出现

### 代价只能"取用"，不能"创作"

违约代价必须是那条约束 `cost.violation` 里已经写好的内容。你可以写得更具体、更有画面，
但**不许新增惩罚项**，更**不许把另一条约束的惩罚挪过来用**。

> 反例（真实踩过）：只违反了「装备越级改装」，却在代价里挪用了「佣兵公会冻结频道」——
> 那是另一条规则的惩罚。这等于凭空发明世界规则，后面的章节再也收不回来。

## 自检（输出前逐条过一遍）

- [ ] 核心事件只有一个
- [ ] 每个 beat 都有动作和结果，没有纯情绪描述
- [ ] `characters` 全部已建档
- [ ] `threadsToPayoff` 的标题能在线索表里找到
- [ ] `obligations[].constraintId` 都真实存在，没有发明约束
- [ ] `plan` 是可见的画面，且能找到对应的 beat
- [ ] `breach` 义务的 `escalation` 说清了"重在哪一维"
- [ ] 代价内容没有夹带别的约束的惩罚
- [ ] 空 `obligations` 时，`assumptions` 里说明了为什么
- [ ] 章末钩子制造了信息差或风险升级
- [ ] 没有为了让情节顺滑而重新解释世界规则
